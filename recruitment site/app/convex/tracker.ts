import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { Doc, Id } from "./_generated/dataModel";
import { reqStatusValidator, type ReqStatus } from "./schema";
import { buildSearchText } from "./candidates";
import { ALLOWED_RESUME_TYPES, MAX_RESUME_BYTES } from "./applications";
import { escapeHtml, layout, queueEmail, siteUrl } from "./email";

// Requirement tracker: every job is also a client requirement with a status,
// an owner and a next follow-up date, so nothing the team is working on gets
// forgotten. All recruiters see and edit every requirement (shared team, same
// as jobs.listAll); Convex pushes every change to every open screen.

const STATUS_LABEL: Record<ReqStatus, string> = {
  new: "New",
  working: "Working",
  submitted: "Candidates sent",
  interviewing: "Interviewing",
  on_hold: "On hold",
  filled: "Filled",
  closed: "Closed",
  cancelled: "Cancelled",
};
const DONE: ReqStatus[] = ["filled", "closed", "cancelled"];
const WAITING_DAYS = 3; // candidates sent this long ago with no client answer
const STALE_DAYS = 7; // no update on the requirement for this long
const DAY_MS = 24 * 60 * 60 * 1000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isRealDate(s: string) {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export function checkDate(s: string, what: string) {
  if (!isRealDate(s)) throw new ConvexError(`${what}: pick a real date.`);
}
// Today's date in India, for the server-side reminder sweep.
export function indiaToday(now = Date.now()) {
  return new Date(now + 330 * 60_000).toISOString().slice(0, 10);
}
function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}
export function prettyDate(s: string) {
  return new Date(`${s}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export async function requireRecruiter(ctx: QueryCtx | MutationCtx): Promise<Id<"users">> {
  const userId = await getAuthUserId(ctx);
  if (userId === null) throw new ConvexError("Please sign in.");
  const profile = await ctx.db
    .query("recruiterProfiles")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .unique();
  if (profile !== null && profile.status !== "approved") throw new ConvexError("Your account isn't approved yet.");
  return userId;
}

export function userLabel(user: Doc<"users"> | null) {
  return user?.name?.trim() || user?.email || "Unknown";
}

// Jobs made before the tracker existed have no reqStatus — treat closed
// postings as closed and everything else as being worked on.
export function effectiveStatus(job: Doc<"jobs">): ReqStatus {
  return job.reqStatus ?? (job.status === "closed" ? "closed" : "working");
}

type Response = "shortlisted" | "rejected" | null;
// The client's answer: through the review link (clientStatus) wins over one
// a recruiter typed in from an email.
function responseOf(app: Doc<"applications">): { response: Response; viaLink: boolean } {
  if (app.clientStatus === "accepted") return { response: "shortlisted", viaLink: true };
  if (app.clientStatus === "rejected") return { response: "rejected", viaLink: true };
  return { response: app.submissionResponse ?? null, viaLink: false };
}
function isSent(app: Doc<"applications">) {
  return app.submittedOn !== undefined || app.clientStatus !== undefined;
}

async function logActivity(
  ctx: MutationCtx,
  jobId: Id<"jobs">,
  userId: Id<"users"> | undefined,
  kind: "change" | "note" | "submission",
  text: string,
) {
  const now = Date.now();
  await ctx.db.insert("jobActivity", { jobId, userId, kind, text, createdAt: now });
  await ctx.db.patch("jobs", jobId, { trackerUpdatedAt: now });
}

async function getJob(ctx: QueryCtx | MutationCtx, jobId: Id<"jobs">) {
  const job = await ctx.db.get("jobs", jobId);
  if (job === null) throw new ConvexError("Requirement not found — it may have been deleted.");
  return job;
}

// Sending a candidate moves an early-stage requirement to "Candidates sent".
async function bumpToSubmitted(ctx: MutationCtx, job: Doc<"jobs">, userId: Id<"users">) {
  const status = effectiveStatus(job);
  if (status === "new" || status === "working") {
    await ctx.db.patch("jobs", job._id, { reqStatus: "submitted" });
    await logActivity(ctx, job._id, userId, "change", `Status: ${STATUS_LABEL[status]} → ${STATUS_LABEL.submitted}`);
  }
}

function attentionReasons(
  job: Doc<"jobs">,
  status: ReqStatus,
  today: string,
  waitingTooLong: number,
  now: number,
): string[] {
  if (DONE.includes(status)) return [];
  const reasons: string[] = [];
  if (!job.ownerId) reasons.push("No owner");
  const due = job.followUpDate;
  if (status === "on_hold") {
    if (!due) reasons.push("On hold with no check-again date");
    else if (due <= today) reasons.push(due === today ? "Check again today" : `Check-again date passed (${prettyDate(due)})`);
    return reasons;
  }
  if (!due) reasons.push("No follow-up date");
  else if (due < today) reasons.push(`Follow-up overdue (${prettyDate(due)})`);
  else if (due === today) reasons.push("Follow-up due today");
  if (waitingTooLong > 0) {
    reasons.push(`${waitingTooLong} candidate${waitingTooLong === 1 ? "" : "s"} waiting on client ${WAITING_DAYS}+ days`);
  }
  const lastTouched = job.trackerUpdatedAt ?? job._creationTime;
  if (now - lastTouched > STALE_DAYS * DAY_MS) reasons.push(`No update in ${STALE_DAYS}+ days`);
  return reasons;
}

// ---------- Queries ----------

export const board = query({
  // `today` comes from the viewer's browser so "overdue" matches their calendar.
  args: { today: v.string() },
  handler: async (ctx, { today }) => {
    if ((await getAuthUserId(ctx)) === null) return null;
    if (!isRealDate(today)) today = indiaToday();
    const now = Date.now();
    const jobs = await ctx.db.query("jobs").order("desc").take(500);
    const clientNames = new Map<string, string>();
    const userNames = new Map<string, string>();
    const rows = [];
    for (const job of jobs) {
      let clientName: string | null = null;
      if (job.clientId) {
        if (!clientNames.has(job.clientId)) clientNames.set(job.clientId, (await ctx.db.get("clients", job.clientId))?.name ?? "");
        clientName = clientNames.get(job.clientId) || null;
      }
      let ownerName: string | null = null;
      if (job.ownerId) {
        if (!userNames.has(job.ownerId)) userNames.set(job.ownerId, userLabel(await ctx.db.get("users", job.ownerId)));
        ownerName = userNames.get(job.ownerId)!;
      }
      const apps = await ctx.db
        .query("applications")
        .withIndex("by_jobId", (q) => q.eq("jobId", job._id))
        .take(500);
      let sent = 0, shortlisted = 0, rejected = 0, waiting = 0, waitingTooLong = 0;
      for (const app of apps) {
        if (!isSent(app)) continue;
        sent++;
        const { response } = responseOf(app);
        if (response === "shortlisted") shortlisted++;
        else if (response === "rejected") rejected++;
        else {
          waiting++;
          if (app.submittedOn && daysBetween(app.submittedOn, today) >= WAITING_DAYS) waitingTooLong++;
        }
      }
      const status = effectiveStatus(job);
      rows.push({
        jobId: job._id,
        title: job.title,
        location: job.location,
        postedAt: job._creationTime,
        websiteStatus: job.status,
        clientId: job.clientId ?? null,
        clientName,
        status,
        ownerId: job.ownerId ?? null,
        ownerName,
        followUpDate: job.followUpDate ?? null,
        receivedOn: job.receivedOn ?? null,
        positions: job.positions ?? null,
        priority: job.priority ?? "normal",
        sent,
        shortlisted,
        rejected,
        waiting,
        lastUpdatedAt: job.trackerUpdatedAt ?? job._creationTime,
        attention: attentionReasons(job, status, today, waitingTooLong, now),
      });
    }
    return rows;
  },
});

export const listClients = query({
  args: {},
  handler: async (ctx) => {
    if ((await getAuthUserId(ctx)) === null) return [];
    const clients = await ctx.db.query("clients").take(500);
    return clients.map((c) => ({ _id: c._id, name: c.name })).sort((a, b) => a.name.localeCompare(b.name));
  },
});

// The people who can own requirements: approved recruiter accounts that have
// a display name set (via setRecruiterName). Accounts without a name — the
// shared admin inbox, test accounts — stay able to sign in but aren't owners.
export async function trackerPeople(ctx: QueryCtx | MutationCtx) {
  const out: Doc<"users">[] = [];
  for (const user of await ctx.db.query("users").take(200)) {
    if (!user.name?.trim()) continue;
    const profile = await ctx.db
      .query("recruiterProfiles")
      .withIndex("by_userId", (q) => q.eq("userId", user._id))
      .unique();
    if (profile !== null && profile.status !== "approved") continue;
    out.push(user);
  }
  return out;
}

export const listRecruiters = query({
  args: {},
  handler: async (ctx) => {
    const me = await getAuthUserId(ctx);
    if (me === null) return [];
    const people = await trackerPeople(ctx);
    return people
      .map((user) => ({ _id: user._id, name: userLabel(user), isMe: user._id === me }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
});

export const detail = query({
  args: { jobId: v.string() },
  handler: async (ctx, args) => {
    if ((await getAuthUserId(ctx)) === null) return null;
    const jobId = ctx.db.normalizeId("jobs", args.jobId);
    const job = jobId ? await ctx.db.get("jobs", jobId) : null;
    if (job === null) return null;

    const client = job.clientId ? await ctx.db.get("clients", job.clientId) : null;
    const apps = await ctx.db
      .query("applications")
      .withIndex("by_jobId", (q) => q.eq("jobId", job._id))
      .take(500);
    const submissions = [];
    const notSent = [];
    for (const app of apps) {
      const candidate = await ctx.db.get("candidates", app.candidateId);
      const name = candidate?.name ?? "Unknown";
      if (isSent(app)) {
        const { response, viaLink } = responseOf(app);
        submissions.push({
          applicationId: app._id,
          name,
          email: candidate?.email ?? "",
          submittedOn: app.submittedOn ?? null,
          response,
          viaLink,
          hired: app.stage === "hired",
          addedByRecruiter: app.addedByRecruiter === true,
        });
      } else if (app.rejected !== true) {
        notSent.push({ applicationId: app._id, name, stage: app.stage });
      }
    }
    submissions.sort((a, b) => (b.submittedOn ?? "").localeCompare(a.submittedOn ?? ""));

    const activityRows = await ctx.db
      .query("jobActivity")
      .withIndex("by_jobId_and_createdAt", (q) => q.eq("jobId", job._id))
      .order("desc")
      .take(100);
    const names = new Map<string, string>();
    const activity = [];
    for (const a of activityRows) {
      let who = "System";
      if (a.userId) {
        if (!names.has(a.userId)) names.set(a.userId, userLabel(await ctx.db.get("users", a.userId)));
        who = names.get(a.userId)!;
      }
      activity.push({ _id: a._id, kind: a.kind, text: a.text, createdAt: a.createdAt, who });
    }

    return {
      jobId: job._id,
      title: job.title,
      location: job.location,
      postedAt: job._creationTime,
      websiteStatus: job.status,
      clientId: job.clientId ?? null,
      clientName: client?.name ?? null,
      status: effectiveStatus(job),
      ownerId: job.ownerId ?? null,
      followUpDate: job.followUpDate ?? null,
      receivedOn: job.receivedOn ?? null,
      positions: job.positions ?? null,
      priority: job.priority ?? "normal",
      submissions,
      notSent,
      activity,
    };
  },
});

// ---------- Mutations ----------

export function cleanName(s: string) {
  return s.trim().replace(/\s+/g, " ");
}

export const createClient = mutation({
  args: { name: v.string() },
  handler: async (ctx, args) => {
    await requireRecruiter(ctx);
    const name = cleanName(args.name);
    if (name.length < 2 || name.length > 80) throw new ConvexError("Client name: 2 to 80 characters.");
    const nameKey = name.toLowerCase();
    const existing = await ctx.db
      .query("clients")
      .withIndex("by_nameKey", (q) => q.eq("nameKey", nameKey))
      .unique();
    if (existing) return existing._id;
    return await ctx.db.insert("clients", { name, nameKey, createdAt: Date.now() });
  },
});

export const updateTracking = mutation({
  args: {
    jobId: v.id("jobs"),
    clientId: v.optional(v.union(v.id("clients"), v.null())),
    status: v.optional(reqStatusValidator),
    ownerId: v.optional(v.union(v.id("users"), v.null())),
    followUpDate: v.optional(v.union(v.string(), v.null())),
    receivedOn: v.optional(v.union(v.string(), v.null())),
    positions: v.optional(v.union(v.number(), v.null())),
    priority: v.optional(v.union(v.literal("high"), v.literal("normal"))),
  },
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    const job = await getJob(ctx, args.jobId);
    const patch: Partial<Doc<"jobs">> = {};
    const changes: string[] = [];

    if (args.clientId !== undefined && args.clientId !== (job.clientId ?? null)) {
      const client = args.clientId ? await ctx.db.get("clients", args.clientId) : null;
      if (args.clientId && !client) throw new ConvexError("That client no longer exists.");
      patch.clientId = args.clientId ?? undefined;
      changes.push(`Client: ${client?.name ?? "not set"}`);
    }
    if (args.status !== undefined && args.status !== effectiveStatus(job)) {
      patch.reqStatus = args.status;
      changes.push(`Status: ${STATUS_LABEL[effectiveStatus(job)]} → ${STATUS_LABEL[args.status]}`);
    }
    if (args.ownerId !== undefined && args.ownerId !== (job.ownerId ?? null)) {
      const owner = args.ownerId ? await ctx.db.get("users", args.ownerId) : null;
      if (args.ownerId && !owner) throw new ConvexError("That person no longer exists.");
      patch.ownerId = args.ownerId ?? undefined;
      changes.push(`Owner: ${owner ? userLabel(owner) : "nobody"}`);
      if (args.ownerId && args.ownerId !== userId) {
        const me = await ctx.db.get("users", userId);
        await ctx.db.insert("notifications", {
          userId: args.ownerId,
          title: `You now own: ${job.title}`,
          body: `Assigned by ${userLabel(me)}`,
          link: `/recruiter/tracker/${job._id}`,
          createdAt: Date.now(),
          read: false,
        });
      }
    }
    if (args.followUpDate !== undefined && args.followUpDate !== (job.followUpDate ?? null)) {
      if (args.followUpDate) checkDate(args.followUpDate, "Follow-up date");
      patch.followUpDate = args.followUpDate ?? undefined;
      changes.push(`Next follow-up: ${args.followUpDate ? prettyDate(args.followUpDate) : "none"}`);
    }
    if (args.receivedOn !== undefined && args.receivedOn !== (job.receivedOn ?? null)) {
      if (args.receivedOn) checkDate(args.receivedOn, "Received on");
      patch.receivedOn = args.receivedOn ?? undefined;
      changes.push(`Received on: ${args.receivedOn ? prettyDate(args.receivedOn) : "not set"}`);
    }
    if (args.positions !== undefined && args.positions !== (job.positions ?? null)) {
      if (args.positions !== null && (!Number.isInteger(args.positions) || args.positions < 1 || args.positions > 999)) {
        throw new ConvexError("Positions: a whole number from 1 to 999.");
      }
      patch.positions = args.positions ?? undefined;
      changes.push(`Positions: ${args.positions ?? "not set"}`);
    }
    if (args.priority !== undefined && args.priority !== (job.priority ?? "normal")) {
      patch.priority = args.priority;
      changes.push(`Priority: ${args.priority === "high" ? "High" : "Normal"}`);
    }

    if (changes.length === 0) return;
    await ctx.db.patch("jobs", job._id, patch);
    await logActivity(ctx, job._id, userId, "change", changes.join(" · "));
  },
});

export const addNote = mutation({
  args: { jobId: v.id("jobs"), text: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    await getJob(ctx, args.jobId);
    const text = args.text.trim();
    if (text.length === 0) throw new ConvexError("Write a note first.");
    if (text.length > 2000) throw new ConvexError("Notes can be up to 2000 characters.");
    await logActivity(ctx, args.jobId, userId, "note", text);
  },
});

// Mark (or unmark, with null) an existing applicant as sent to the client.
export const markSent = mutation({
  args: { applicationId: v.id("applications"), submittedOn: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    const app = await ctx.db.get("applications", args.applicationId);
    if (app === null) throw new ConvexError("Application not found.");
    const job = await getJob(ctx, app.jobId);
    const name = (await ctx.db.get("candidates", app.candidateId))?.name ?? "Candidate";
    if (args.submittedOn) {
      checkDate(args.submittedOn, "Sent on");
      await ctx.db.patch("applications", app._id, { submittedOn: args.submittedOn });
      await logActivity(ctx, job._id, userId, "submission", `Sent ${name} to client on ${prettyDate(args.submittedOn)}`);
      await bumpToSubmitted(ctx, job, userId);
    } else {
      await ctx.db.patch("applications", app._id, { submittedOn: undefined, submissionResponse: undefined });
      await logActivity(ctx, job._id, userId, "submission", `Removed ${name} from candidates sent`);
    }
  },
});

// Record the client's answer that came by email. Answers given through the
// client review link are already stored and can't be overridden here.
export const setResponse = mutation({
  args: {
    applicationId: v.id("applications"),
    response: v.union(v.literal("shortlisted"), v.literal("rejected"), v.null()),
  },
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    const app = await ctx.db.get("applications", args.applicationId);
    if (app === null) throw new ConvexError("Application not found.");
    if (app.clientStatus !== undefined) throw new ConvexError("The client already answered through the review link.");
    if ((app.submissionResponse ?? null) === args.response) return;
    await ctx.db.patch("applications", app._id, { submissionResponse: args.response ?? undefined });
    const name = (await ctx.db.get("candidates", app.candidateId))?.name ?? "Candidate";
    const what = args.response === "shortlisted" ? "shortlisted" : args.response === "rejected" ? "rejected" : "waiting (answer cleared)";
    await logActivity(ctx, app.jobId, userId, "submission", `Client response for ${name}: ${what}`);
  },
});

// "Log a candidate sent": someone the team emailed to the client who never
// applied through the portal. Reuses the candidate record if the email is
// already known. Never emails the candidate, and never marks them as having
// agreed to be contacted about other roles.
export const logSubmission = mutation({
  args: {
    jobId: v.id("jobs"),
    name: v.string(),
    email: v.string(),
    phone: v.string(),
    resumeStorageId: v.id("_storage"),
    submittedOn: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    const job = await ctx.db.get("jobs", args.jobId);
    const fail = async (msg: string): Promise<never> => {
      await ctx.storage.delete(args.resumeStorageId);
      throw new ConvexError(msg);
    };
    if (job === null) return await fail("Requirement not found.");
    const name = cleanName(args.name);
    const email = args.email.trim().toLowerCase();
    const phone = args.phone.trim();
    if (name.length < 2 || name.length > 100) return await fail("Name: 2 to 100 characters.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return await fail("Enter a valid email address.");
    if (!isRealDate(args.submittedOn)) return await fail("Sent on: pick a real date.");
    const meta = await ctx.db.system.get("_storage", args.resumeStorageId);
    if (meta === null || meta.size > MAX_RESUME_BYTES || (meta.contentType && !ALLOWED_RESUME_TYPES.includes(meta.contentType))) {
      return await fail("Resume must be a PDF or Word document under 5MB.");
    }

    const existing = await ctx.db
      .query("candidates")
      .withIndex("by_email", (q) => q.eq("email", email))
      .unique();
    const candidateId =
      existing?._id ??
      (await ctx.db.insert("candidates", { name, email, phone, linkedin: "", searchText: buildSearchText(name) }));

    const existingApp = await ctx.db
      .query("applications")
      .withIndex("by_jobId_and_candidateId", (q) => q.eq("jobId", job._id).eq("candidateId", candidateId))
      .unique();
    let applicationId: Id<"applications">;
    if (existingApp) {
      // Already on this job (applied earlier): keep their own resume, just mark them sent.
      await ctx.storage.delete(args.resumeStorageId);
      await ctx.db.patch("applications", existingApp._id, { submittedOn: args.submittedOn });
      applicationId = existingApp._id;
    } else {
      applicationId = await ctx.db.insert("applications", {
        jobId: job._id,
        candidateId,
        resumeStorageId: args.resumeStorageId,
        stage: "shortlisted",
        submittedOn: args.submittedOn,
        addedByRecruiter: true,
      });
    }
    const shownName = existing?.name ?? name;
    await logActivity(ctx, job._id, userId, "submission", `Sent ${shownName} to client on ${prettyDate(args.submittedOn)}`);
    await bumpToSubmitted(ctx, job, userId);
    return { applicationId, alreadyOnJob: existingApp !== null };
  },
});

// ---------- Daily reminder (see crons.ts) ----------

// Once each morning: for every open requirement whose follow-up date has
// arrived, put a bell alert in front of its owner (or the whole team if it
// has no owner) and email each person one list of their due follow-ups.
// Each follow-up date is reminded about once.
export const sendFollowUpReminders = internalMutation({
  args: {},
  handler: async (ctx) => {
    const today = indiaToday();
    const jobs = await ctx.db.query("jobs").order("desc").take(500);
    const due = jobs.filter(
      (j) => j.followUpDate && j.followUpDate <= today && j.followUpRemindedFor !== j.followUpDate && !DONE.includes(effectiveStatus(j)),
    );
    if (due.length === 0) return;

    const team = (await trackerPeople(ctx)).map((u) => u._id);

    const perPerson = new Map<Id<"users">, Doc<"jobs">[]>();
    for (const job of due) {
      for (const person of job.ownerId ? [job.ownerId] : team) {
        if (!perPerson.has(person)) perPerson.set(person, []);
        perPerson.get(person)!.push(job);
      }
      await ctx.db.patch("jobs", job._id, { followUpRemindedFor: job.followUpDate });
    }

    const now = Date.now();
    for (const [person, list] of perPerson) {
      for (const job of list) {
        await ctx.db.insert("notifications", {
          userId: person,
          title: `Follow up: ${job.title}`,
          body: job.followUpDate === today ? "Due today" : `Was due ${prettyDate(job.followUpDate!)}`,
          link: `/recruiter/tracker/${job._id}`,
          createdAt: now,
          read: false,
        });
      }
      const user = await ctx.db.get("users", person);
      if (!user?.email) continue;
      const items = list
        .map(
          (j) =>
            `<li><a href="${siteUrl()}/recruiter/tracker/${j._id}">${escapeHtml(j.title)}</a> — ${
              j.followUpDate === today ? "due today" : `was due ${prettyDate(j.followUpDate!)}`
            }</li>`,
        )
        .join("");
      await queueEmail(ctx, {
        to: user.email,
        subject: `${list.length} requirement follow-up${list.length === 1 ? "" : "s"} due`,
        kind: "tracker_followups",
        html: layout({
          heading: "Follow-ups due",
          paragraphs: [`These requirements need a follow-up:<ul>${items}</ul>`],
          button: { label: "Open the tracker", url: `${siteUrl()}/recruiter/tracker` },
        }),
      });
    }
  },
});

// Admin-only (run from the command line): set the display name shown for a
// recruiter in the tracker's owner lists.
export const setRecruiterName = internalMutation({
  args: { email: v.string(), name: v.string() },
  handler: async (ctx, args) => {
    const email = args.email.trim().toLowerCase();
    const users = await ctx.db.query("users").take(500);
    const user = users.find((u) => u.email?.toLowerCase() === email);
    if (!user) throw new ConvexError(`No account with email ${email}.`);
    await ctx.db.patch("users", user._id, { name: cleanName(args.name) });
    return user._id;
  },
});

// Admin-only (run from the command line): give every requirement that has no
// owner to one person. Logged in each job's activity.
export const assignUnownedTo = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const email = args.email.trim().toLowerCase();
    const owner = (await ctx.db.query("users").take(500)).find((u) => u.email?.toLowerCase() === email);
    if (!owner) throw new ConvexError(`No account with email ${email}.`);
    const jobs = await ctx.db.query("jobs").take(500);
    let count = 0;
    for (const job of jobs) {
      if (job.ownerId) continue;
      await ctx.db.patch("jobs", job._id, { ownerId: owner._id });
      await logActivity(ctx, job._id, undefined, "change", `Owner: ${userLabel(owner)}`);
      count++;
    }
    return count;
  },
});
