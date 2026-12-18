import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { Doc, Id } from "./_generated/dataModel";
import { prospectStageValidator, touchKindValidator, type ProspectStage } from "./schema";
import {
  checkDate,
  cleanName,
  indiaToday,
  isRealDate,
  prettyDate,
  requireRecruiter,
  trackerPeople,
  userLabel,
} from "./tracker";
import { escapeHtml, layout, queueEmail, siteUrl } from "./email";

// New-business outreach: companies we approach to ask whether they have
// hiring needs. Shared by the whole team, like the requirement tracker.
// When a prospect is won it gets a matching `clients` row, so its job
// requirements can be tracked in the requirement tracker straight away.

export const STAGE_LABEL: Record<ProspectStage, string> = {
  to_contact: "To contact",
  contacted: "Contacted",
  replied: "Replied",
  meeting: "Meeting booked",
  proposal: "Terms sent",
  won: "Won",
  lost: "Lost",
  not_now: "Not now",
};
const ACTIVE: ProspectStage[] = ["contacted", "replied", "meeting", "proposal"];
const TOUCH_LABEL = { email: "Email", call: "Call", linkedin: "LinkedIn message", meeting: "Meeting", other: "Other" } as const;
const STALE_DAYS = 30; // in an active stage with no logged contact for this long
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PROSPECTS = 2000;

// ---------- Input checks ----------

function text(value: string | undefined | null, what: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const t = value.trim();
  if (t.length === 0) return undefined;
  if (t.length > max) throw new ConvexError(`${what}: up to ${max} characters.`);
  return t;
}

const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[a-zA-Z]{2,}$/;
function email(value: string | undefined | null): string | undefined {
  const t = text(value, "Email", 200);
  if (t === undefined) return undefined;
  if (!EMAIL_RE.test(t)) throw new ConvexError(`"${t}" doesn't look like an email address.`);
  return t.toLowerCase();
}

// Only plain web addresses are stored, so a saved link can never run code
// when someone clicks it (e.g. a "javascript:" link).
function webUrl(value: string | undefined | null, what: string): string | undefined {
  const t = text(value, what, 300);
  if (t === undefined) return undefined;
  const withScheme = /^https?:\/\//i.test(t) ? t : `https://${t}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new ConvexError(`${what}: "${t}" isn't a web address.`);
  }
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname.includes(".")) {
    throw new ConvexError(`${what}: "${t}" isn't a web address.`);
  }
  return parsed.toString();
}

function companyName(value: string) {
  const name = cleanName(value);
  if (name.length < 2 || name.length > 100) throw new ConvexError("Company name: 2 to 100 characters.");
  return name;
}

// Viewer for queries: null when not signed in or not approved.
async function viewer(ctx: QueryCtx): Promise<Id<"users"> | null> {
  const userId = await getAuthUserId(ctx);
  if (userId === null) return null;
  const profile = await ctx.db
    .query("recruiterProfiles")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .unique();
  if (profile !== null && profile.status !== "approved") return null;
  return userId;
}

async function getProspect(ctx: QueryCtx | MutationCtx, prospectId: Id<"prospects">) {
  const p = await ctx.db.get("prospects", prospectId);
  if (p === null) throw new ConvexError("This company couldn't be found — it may have been deleted.");
  return p;
}

async function logActivity(
  ctx: MutationCtx,
  prospectId: Id<"prospects">,
  userId: Id<"users"> | undefined,
  entry: { kind: "change" | "note" | "touch"; text: string; touchKind?: keyof typeof TOUCH_LABEL; toStage?: ProspectStage },
  at?: number, // when it happened, if earlier than now (e.g. an email sent last week)
) {
  const now = Date.now();
  await ctx.db.insert("prospectActivity", { prospectId, userId, createdAt: at ?? now, ...entry });
  await ctx.db.patch("prospects", prospectId, { updatedAt: now });
}

// "YYYY-MM-DD" → a timestamp on that day: now if it's today, otherwise
// midday India time. Dates in the future are refused.
function pastDay(day: string | undefined | null, what: string): number | undefined {
  if (!day) return undefined;
  checkDate(day, what);
  const now = Date.now();
  const today = indiaToday(now);
  if (day > today) throw new ConvexError(`${what} can't be in the future.`);
  return day === today ? now : Date.parse(`${day}T12:00:00+05:30`);
}

function plusDays(day: string, days: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

// Records one past or present contact (email, call…) on a company: logs
// it on the day it happened, keeps "last contacted" right, and moves a
// "To contact" company to "Contacted". Returns false if the exact same
// contact was already logged (so re-importing a file doesn't double up).
async function recordTouch(
  ctx: MutationCtx,
  p: Doc<"prospects">,
  userId: Id<"users">,
  touchKind: keyof typeof TOUCH_LABEL,
  note: string | undefined,
  at: number,
): Promise<boolean> {
  const text = `${TOUCH_LABEL[touchKind]}${note ? ` — ${note}` : ""}`;
  const sameTime = await ctx.db
    .query("prospectActivity")
    .withIndex("by_prospectId_and_createdAt", (q) => q.eq("prospectId", p._id).eq("createdAt", at))
    .take(20);
  if (sameTime.some((a) => a.kind === "touch" && a.text === text)) return false;

  await ctx.db.patch("prospects", p._id, { lastTouchedAt: Math.max(p.lastTouchedAt ?? 0, at) });
  await logActivity(ctx, p._id, userId, { kind: "touch", touchKind, text }, at);
  if (p.stage === "to_contact") {
    await ctx.db.patch("prospects", p._id, { stage: "contacted" });
    await logActivity(
      ctx,
      p._id,
      userId,
      { kind: "change", text: `Stage: ${STAGE_LABEL.to_contact} → ${STAGE_LABEL.contacted}`, toStage: "contacted" },
      at,
    );
  }
  return true;
}

// A won prospect becomes a client in the requirement tracker. Re-uses an
// existing client with the same name rather than making a duplicate.
async function ensureClient(ctx: MutationCtx, prospect: Doc<"prospects">): Promise<Id<"clients">> {
  if (prospect.clientId && (await ctx.db.get("clients", prospect.clientId))) return prospect.clientId;
  const existing = await ctx.db
    .query("clients")
    .withIndex("by_nameKey", (q) => q.eq("nameKey", prospect.nameKey))
    .unique();
  const clientId = existing?._id ?? (await ctx.db.insert("clients", { name: prospect.name, nameKey: prospect.nameKey, createdAt: Date.now() }));
  await ctx.db.patch("prospects", prospect._id, { clientId });
  return clientId;
}

function dayOf(ms: number) {
  return new Date(ms + 330 * 60_000).toISOString().slice(0, 10); // India date
}
function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

function attentionReasons(p: Doc<"prospects">, today: string): string[] {
  if (p.stage === "won" || p.stage === "lost") return [];
  const reasons: string[] = [];
  if (!p.ownerId) reasons.push("No owner");
  const due = p.followUpDate;
  if (p.stage === "not_now") {
    if (!due) reasons.push("No check-back date");
    else if (due <= today) reasons.push(due === today ? "Check back today" : `Check-back date passed (${prettyDate(due)})`);
    return reasons;
  }
  if (due && due < today) reasons.push(`Follow-up overdue (${prettyDate(due)})`);
  else if (due === today) reasons.push("Follow-up due today");
  if (ACTIVE.includes(p.stage)) {
    if (!due) reasons.push("No follow-up date");
    if (p.lastTouchedAt && daysBetween(dayOf(p.lastTouchedAt), today) >= STALE_DAYS) {
      reasons.push(`No contact in ${STALE_DAYS}+ days`);
    }
  }
  return reasons;
}

// ---------- Queries ----------

export const board = query({
  // `today` and `weekStart` come from the viewer's browser (YYYY-MM-DD), so
  // "overdue" and "this week" match their calendar.
  args: { today: v.string(), weekStart: v.string() },
  handler: async (ctx, args) => {
    if ((await viewer(ctx)) === null) return null;
    const today = isRealDate(args.today) ? args.today : indiaToday();
    const weekStart = isRealDate(args.weekStart) ? args.weekStart : today;

    const prospects = await ctx.db.query("prospects").order("desc").take(MAX_PROSPECTS);
    const userNames = new Map<string, string>();
    const rows = [];
    for (const p of prospects) {
      let ownerName: string | null = null;
      if (p.ownerId) {
        if (!userNames.has(p.ownerId)) userNames.set(p.ownerId, userLabel(await ctx.db.get("users", p.ownerId)));
        ownerName = userNames.get(p.ownerId)!;
      }
      const contacts = await ctx.db
        .query("prospectContacts")
        .withIndex("by_prospectId", (q) => q.eq("prospectId", p._id))
        .take(50);
      const primary = contacts.find((c) => c.isPrimary) ?? contacts[0] ?? null;
      rows.push({
        prospectId: p._id,
        name: p.name,
        industry: p.industry ?? null,
        location: p.location ?? null,
        source: p.source ?? null,
        priority: p.priority,
        stage: p.stage,
        ownerId: p.ownerId ?? null,
        ownerName,
        followUpDate: p.followUpDate ?? null,
        lastTouchedAt: p.lastTouchedAt ?? null,
        updatedAt: p.updatedAt,
        clientId: p.clientId ?? null,
        contactName: primary ? primary.name + (primary.title ? `, ${primary.title}` : "") : null,
        contactCount: contacts.length,
        attention: attentionReasons(p, today),
      });
    }

    // This week's numbers, from the activity log.
    const since = Date.parse(`${weekStart}T00:00:00+05:30`);
    const recent = await ctx.db
      .query("prospectActivity")
      .withIndex("by_createdAt", (q) => q.gte("createdAt", since))
      .take(5000);
    const touched = new Set<string>();
    let touches = 0;
    const reached = { replied: new Set<string>(), meeting: new Set<string>(), won: new Set<string>() };
    for (const a of recent) {
      if (a.kind === "touch") {
        touches++;
        touched.add(a.prospectId);
      }
      if (a.toStage === "replied" || a.toStage === "meeting" || a.toStage === "won") reached[a.toStage].add(a.prospectId);
    }

    return {
      rows,
      truncated: prospects.length === MAX_PROSPECTS,
      week: {
        touches,
        companiesTouched: touched.size,
        replies: reached.replied.size,
        meetings: reached.meeting.size,
        won: reached.won.size,
      },
    };
  },
});

export const detail = query({
  args: { prospectId: v.string() },
  handler: async (ctx, args) => {
    if ((await viewer(ctx)) === null) return null;
    const id = ctx.db.normalizeId("prospects", args.prospectId);
    const p = id ? await ctx.db.get("prospects", id) : null;
    if (p === null) return null;

    const contacts = await ctx.db
      .query("prospectContacts")
      .withIndex("by_prospectId", (q) => q.eq("prospectId", p._id))
      .take(50);
    contacts.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.createdAt - b.createdAt);

    const activityRows = await ctx.db
      .query("prospectActivity")
      .withIndex("by_prospectId_and_createdAt", (q) => q.eq("prospectId", p._id))
      .order("desc")
      .take(200);
    const names = new Map<string, string>();
    const activity = [];
    for (const a of activityRows) {
      let who = "System";
      if (a.userId) {
        if (!names.has(a.userId)) names.set(a.userId, userLabel(await ctx.db.get("users", a.userId)));
        who = names.get(a.userId)!;
      }
      activity.push({ _id: a._id, kind: a.kind, touchKind: a.touchKind ?? null, text: a.text, createdAt: a.createdAt, who });
    }

    const client = p.clientId ? await ctx.db.get("clients", p.clientId) : null;
    return {
      prospectId: p._id,
      name: p.name,
      industry: p.industry ?? "",
      location: p.location ?? "",
      size: p.size ?? "",
      website: p.website ?? "",
      source: p.source ?? "",
      hiringNeeds: p.hiringNeeds ?? "",
      priority: p.priority,
      stage: p.stage,
      ownerId: p.ownerId ?? null,
      followUpDate: p.followUpDate ?? null,
      lastTouchedAt: p.lastTouchedAt ?? null,
      lostReason: p.lostReason ?? "",
      clientId: client?._id ?? null,
      clientName: client?.name ?? null,
      createdAt: p.createdAt,
      contacts: contacts.map((c) => ({
        _id: c._id,
        name: c.name,
        title: c.title ?? "",
        email: c.email ?? "",
        phone: c.phone ?? "",
        linkedin: c.linkedin ?? "",
        isPrimary: c.isPrimary,
      })),
      activity,
    };
  },
});

export const listTemplates = query({
  args: {},
  handler: async (ctx) => {
    if ((await viewer(ctx)) === null) return [];
    const templates = await ctx.db.query("outreachTemplates").take(200);
    return templates
      .map((t) => ({ _id: t._id, name: t.name, subject: t.subject, body: t.body, updatedAt: t.updatedAt }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
});

// ---------- Companies ----------

const contactFields = {
  name: v.string(),
  title: v.optional(v.string()),
  email: v.optional(v.string()),
  phone: v.optional(v.string()),
  linkedin: v.optional(v.string()),
};

// "priya.shah@x.com" → "Priya Shah"; a shared inbox like "iso20022@x.com"
// or "hr@x.com" keeps the full address as its name.
function nameFromEmail(address: string) {
  const parts = (address.split("@")[0] ?? "").split(/[._-]+/).filter(Boolean);
  const looksPersonal = parts.length >= 2 && parts.every((w) => /^[a-z]{2,}$/i.test(w));
  return looksPersonal ? parts.map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join(" ").slice(0, 100) : address.slice(0, 100);
}

function cleanContact(c: { name: string; title?: string; email?: string; phone?: string; linkedin?: string }) {
  const name = text(c.name, "Contact name", 100);
  if (!name) throw new ConvexError("Contact name is required.");
  return {
    name,
    title: text(c.title, "Job title", 100),
    email: email(c.email),
    phone: text(c.phone, "Phone", 40),
    linkedin: webUrl(c.linkedin, "LinkedIn"),
  };
}

export const create = mutation({
  args: {
    name: v.string(),
    industry: v.optional(v.string()),
    location: v.optional(v.string()),
    website: v.optional(v.string()),
    source: v.optional(v.string()),
    hiringNeeds: v.optional(v.string()),
    priority: v.optional(v.union(v.literal("high"), v.literal("normal"))),
    ownerId: v.optional(v.id("users")),
    contact: v.optional(v.object(contactFields)),
  },
  returns: v.object({ prospectId: v.id("prospects"), existed: v.boolean() }),
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    const name = companyName(args.name);
    const nameKey = name.toLowerCase();
    const existing = await ctx.db
      .query("prospects")
      .withIndex("by_nameKey", (q) => q.eq("nameKey", nameKey))
      .first();
    if (existing) return { prospectId: existing._id, existed: true };

    if (args.ownerId && !(await ctx.db.get("users", args.ownerId))) throw new ConvexError("That person no longer exists.");
    const contact = args.contact && args.contact.name.trim() ? cleanContact(args.contact) : null;
    const now = Date.now();
    const prospectId = await ctx.db.insert("prospects", {
      name,
      nameKey,
      industry: text(args.industry, "Industry", 100),
      location: text(args.location, "Location", 100),
      website: webUrl(args.website, "Website"),
      source: text(args.source, "Source", 100),
      hiringNeeds: text(args.hiringNeeds, "Hiring needs", 2000),
      priority: args.priority ?? "normal",
      stage: "to_contact",
      ownerId: args.ownerId ?? userId,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    });
    if (contact) await ctx.db.insert("prospectContacts", { prospectId, ...contact, isPrimary: true, createdAt: now });
    await logActivity(ctx, prospectId, userId, { kind: "change", text: "Added to outreach", toStage: "to_contact" });
    return { prospectId, existed: false };
  },
});

export const update = mutation({
  args: {
    prospectId: v.id("prospects"),
    name: v.optional(v.string()),
    industry: v.optional(v.string()),
    location: v.optional(v.string()),
    size: v.optional(v.string()),
    website: v.optional(v.string()),
    source: v.optional(v.string()),
    hiringNeeds: v.optional(v.string()),
    priority: v.optional(v.union(v.literal("high"), v.literal("normal"))),
    stage: v.optional(prospectStageValidator),
    ownerId: v.optional(v.union(v.id("users"), v.null())),
    followUpDate: v.optional(v.union(v.string(), v.null())),
    lostReason: v.optional(v.string()),
    notes: v.optional(v.string()),
  },
  returns: v.object({ clientId: v.union(v.id("clients"), v.null()) }),
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    const p = await getProspect(ctx, args.prospectId);
    const patch: Partial<Doc<"prospects">> = {};
    const changes: string[] = [];

    if (args.name !== undefined) {
      const name = companyName(args.name);
      if (name !== p.name) {
        const nameKey = name.toLowerCase();
        const clash = await ctx.db
          .query("prospects")
          .withIndex("by_nameKey", (q) => q.eq("nameKey", nameKey))
          .first();
        if (clash && clash._id !== p._id) throw new ConvexError(`"${name}" is already in outreach.`);
        patch.name = name;
        patch.nameKey = nameKey;
        changes.push(`Name: ${name}`);
      }
    }
    const details: [keyof Doc<"prospects">, string, string | undefined][] = [];
    if (args.industry !== undefined) details.push(["industry", "Industry", text(args.industry, "Industry", 100)]);
    if (args.location !== undefined) details.push(["location", "Location", text(args.location, "Location", 100)]);
    if (args.size !== undefined) details.push(["size", "Company size", text(args.size, "Company size", 50)]);
    if (args.website !== undefined) details.push(["website", "Website", webUrl(args.website, "Website")]);
    if (args.source !== undefined) details.push(["source", "Source", text(args.source, "Source", 100)]);
    if (args.hiringNeeds !== undefined) details.push(["hiringNeeds", "Hiring needs", text(args.hiringNeeds, "Hiring needs", 2000)]);
    if (args.lostReason !== undefined) details.push(["lostReason", "Reason", text(args.lostReason, "Reason", 500)]);
    if (args.notes !== undefined) details.push(["notes", "Notes", text(args.notes, "Notes", 2000)]);
    for (const [field, label, value] of details) {
      if ((p[field] ?? undefined) !== value) {
        (patch as Record<string, unknown>)[field] = value;
        changes.push(field === "hiringNeeds" || field === "notes" ? `${label} updated` : `${label}: ${value ?? "cleared"}`);
      }
    }

    if (args.priority !== undefined && args.priority !== p.priority) {
      patch.priority = args.priority;
      changes.push(`Priority: ${args.priority === "high" ? "High" : "Normal"}`);
    }
    if (args.ownerId !== undefined && args.ownerId !== (p.ownerId ?? null)) {
      const owner = args.ownerId ? await ctx.db.get("users", args.ownerId) : null;
      if (args.ownerId && !owner) throw new ConvexError("That person no longer exists.");
      patch.ownerId = args.ownerId ?? undefined;
      changes.push(`Owner: ${owner ? userLabel(owner) : "nobody"}`);
      if (args.ownerId && args.ownerId !== userId) {
        const me = await ctx.db.get("users", userId);
        await ctx.db.insert("notifications", {
          userId: args.ownerId,
          title: `You now own outreach: ${patch.name ?? p.name}`,
          body: `Assigned by ${userLabel(me)}`,
          link: `/recruiter/outreach/${p._id}`,
          createdAt: Date.now(),
          read: false,
        });
      }
    }
    if (args.followUpDate !== undefined && args.followUpDate !== (p.followUpDate ?? null)) {
      if (args.followUpDate) checkDate(args.followUpDate, "Follow-up date");
      patch.followUpDate = args.followUpDate ?? undefined;
      changes.push(`Next follow-up: ${args.followUpDate ? prettyDate(args.followUpDate) : "none"}`);
    }

    let toStage: ProspectStage | undefined;
    if (args.stage !== undefined && args.stage !== p.stage) {
      toStage = args.stage;
      patch.stage = args.stage;
      changes.unshift(`Stage: ${STAGE_LABEL[p.stage]} → ${STAGE_LABEL[args.stage]}`);
      // Won and lost are finished — no more follow-ups to chase.
      if ((args.stage === "won" || args.stage === "lost") && args.followUpDate === undefined && p.followUpDate) {
        patch.followUpDate = undefined;
      }
    }

    if (changes.length > 0) {
      await ctx.db.patch("prospects", p._id, patch);
      await logActivity(ctx, p._id, userId, { kind: "change", text: changes.join(" · "), toStage });
    }

    let clientId = p.clientId ?? null;
    if (toStage === "won") {
      const hadClient = clientId !== null;
      clientId = await ensureClient(ctx, { ...p, ...patch });
      if (!hadClient) {
        await logActivity(ctx, p._id, userId, {
          kind: "change",
          text: "Became a client — their job requirements can now be tracked in the requirement tracker.",
        });
      }
    }
    return { clientId };
  },
});

export const remove = mutation({
  args: { prospectId: v.id("prospects") },
  handler: async (ctx, args) => {
    await requireRecruiter(ctx);
    const p = await getProspect(ctx, args.prospectId);
    const contacts = await ctx.db
      .query("prospectContacts")
      .withIndex("by_prospectId", (q) => q.eq("prospectId", p._id))
      .take(100);
    for (const c of contacts) await ctx.db.delete("prospectContacts", c._id);
    const activity = await ctx.db
      .query("prospectActivity")
      .withIndex("by_prospectId_and_createdAt", (q) => q.eq("prospectId", p._id))
      .take(1000);
    for (const a of activity) await ctx.db.delete("prospectActivity", a._id);
    await ctx.db.delete("prospects", p._id);
  },
});

// ---------- Contacts ----------

export const addContact = mutation({
  args: { prospectId: v.id("prospects"), ...contactFields },
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    await getProspect(ctx, args.prospectId);
    const contact = cleanContact(args);
    const existing = await ctx.db
      .query("prospectContacts")
      .withIndex("by_prospectId", (q) => q.eq("prospectId", args.prospectId))
      .take(50);
    if (existing.length >= 50) throw new ConvexError("A company can have up to 50 contacts.");
    await ctx.db.insert("prospectContacts", {
      prospectId: args.prospectId,
      ...contact,
      isPrimary: existing.length === 0,
      createdAt: Date.now(),
    });
    await logActivity(ctx, args.prospectId, userId, {
      kind: "change",
      text: `Contact added: ${contact.name}${contact.title ? `, ${contact.title}` : ""}`,
    });
  },
});

export const updateContact = mutation({
  args: { contactId: v.id("prospectContacts"), ...contactFields, isPrimary: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    await requireRecruiter(ctx);
    const c = await ctx.db.get("prospectContacts", args.contactId);
    if (c === null) throw new ConvexError("This contact couldn't be found.");
    const contact = cleanContact(args);
    await ctx.db.replace("prospectContacts", c._id, {
      prospectId: c.prospectId,
      ...contact,
      isPrimary: args.isPrimary ?? c.isPrimary,
      createdAt: c.createdAt,
    });
    if (args.isPrimary === true && !c.isPrimary) {
      const others = await ctx.db
        .query("prospectContacts")
        .withIndex("by_prospectId", (q) => q.eq("prospectId", c.prospectId))
        .take(50);
      for (const o of others) if (o._id !== c._id && o.isPrimary) await ctx.db.patch("prospectContacts", o._id, { isPrimary: false });
    }
  },
});

export const removeContact = mutation({
  args: { contactId: v.id("prospectContacts") },
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    const c = await ctx.db.get("prospectContacts", args.contactId);
    if (c === null) return;
    await ctx.db.delete("prospectContacts", c._id);
    if (c.isPrimary) {
      const next = await ctx.db
        .query("prospectContacts")
        .withIndex("by_prospectId", (q) => q.eq("prospectId", c.prospectId))
        .first();
      if (next) await ctx.db.patch("prospectContacts", next._id, { isPrimary: true });
    }
    await logActivity(ctx, c.prospectId, userId, { kind: "change", text: `Contact removed: ${c.name}` });
  },
});

// ---------- Activity ----------

// Log an email/call/LinkedIn message/meeting. The first one moves a
// "To contact" company to "Contacted" automatically.
// ---------- The simple list: one row per company ----------

const IST_MS = 5.5 * 60 * 60 * 1000;
const istDay = (at: number) => new Date(at + IST_MS).toISOString().slice(0, 10);

export const simpleList = query({
  args: {},
  handler: async (ctx) => {
    if ((await viewer(ctx)) === null) return null;
    const prospects = await ctx.db.query("prospects").order("desc").take(MAX_PROSPECTS);
    const rows = [];
    for (const p of prospects) {
      const contacts = await ctx.db
        .query("prospectContacts")
        .withIndex("by_prospectId", (q) => q.eq("prospectId", p._id))
        .take(200);
      rows.push({
        prospectId: p._id,
        name: p.name,
        website: p.website ?? null,
        stage: p.stage,
        contactedOn: p.lastTouchedAt ? istDay(p.lastTouchedAt) : null,
        followUpDate: p.followUpDate ?? null,
        notes: p.notes ?? "",
        emails: contacts
          .filter((c) => c.email)
          .map((c) => ({
            name: c.name,
            email: c.email!,
            title: c.lookupTitle ?? c.title ?? null,
            lookupStatus: c.lookupStatus ?? null,
            lookupLevel: c.lookupLevel ?? null,
            lookupSummary: c.lookupSummary ?? null,
            lookupSource: c.lookupSource ?? null,
          })),
      });
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  },
});

// Sets (or clears) the "Contacted on" date straight from the list. Setting it
// moves "Not contacted" to "Contacted" and, if no follow-up is set, adds one
// a week later.
export const setContactedOn = mutation({
  args: { prospectId: v.id("prospects"), date: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    const p = await getProspect(ctx, args.prospectId);
    if (args.date === null) {
      await ctx.db.patch("prospects", p._id, { lastTouchedAt: undefined, updatedAt: Date.now() });
      await logActivity(ctx, p._id, userId, { kind: "change", text: "Contacted date cleared" });
      return;
    }
    const at = pastDay(args.date, "Contacted on")!;
    const patch: Partial<Doc<"prospects">> = { lastTouchedAt: at, updatedAt: Date.now() };
    if (p.stage === "to_contact") patch.stage = "contacted";
    if (!p.followUpDate && p.stage !== "won" && p.stage !== "lost") patch.followUpDate = plusDays(args.date, 7);
    await ctx.db.patch("prospects", p._id, patch);
    await logActivity(ctx, p._id, userId, {
      kind: "change",
      text: `Contacted on ${prettyDate(args.date)}${patch.followUpDate ? ` · follow up ${prettyDate(patch.followUpDate)}` : ""}`,
      toStage: patch.stage,
    });
  },
});

export const logTouch = mutation({
  args: {
    prospectId: v.id("prospects"),
    touchKind: touchKindValidator,
    note: v.optional(v.string()),
    happenedOn: v.optional(v.string()), // "YYYY-MM-DD"; default today
    followUpDate: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    const p = await getProspect(ctx, args.prospectId);
    const note = text(args.note, "Note", 2000);
    const at = pastDay(args.happenedOn, "The date it happened") ?? Date.now();
    if (args.followUpDate) checkDate(args.followUpDate, "Next follow-up");
    if (args.followUpDate !== undefined) await ctx.db.patch("prospects", p._id, { followUpDate: args.followUpDate ?? undefined });
    const logged = await recordTouch(ctx, p, userId, args.touchKind, note, at);
    if (!logged) throw new ConvexError("That contact is already logged.");
    if (args.followUpDate && args.followUpDate !== p.followUpDate) {
      await logActivity(ctx, p._id, userId, { kind: "change", text: `Next follow-up: ${prettyDate(args.followUpDate)}` });
    }
  },
});

export const addNote = mutation({
  args: { prospectId: v.id("prospects"), text: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    await getProspect(ctx, args.prospectId);
    const note = text(args.text, "Note", 2000);
    if (!note) throw new ConvexError("Write a note first.");
    await logActivity(ctx, args.prospectId, userId, { kind: "note", text: note });
  },
});

// ---------- Import (from a spreadsheet saved as CSV) ----------

const importRow = v.object({
  company: v.string(),
  industry: v.optional(v.string()),
  location: v.optional(v.string()),
  size: v.optional(v.string()),
  website: v.optional(v.string()),
  source: v.optional(v.string()),
  hiringNeeds: v.optional(v.string()),
  contactName: v.optional(v.string()),
  contactTitle: v.optional(v.string()),
  contactEmail: v.optional(v.string()),
  contactPhone: v.optional(v.string()),
  contactLinkedin: v.optional(v.string()),
  contactedOn: v.optional(v.string()), // "YYYY-MM-DD": an email already sent
  followUpOn: v.optional(v.string()), // "YYYY-MM-DD"
  notes: v.optional(v.string()),
});

// One batch of up to 100 rows (the screen sends a big file in batches).
// A company already in outreach isn't duplicated; a new contact on that row
// is added to it instead. Bad rows are skipped with the reason.
export const importBatch = mutation({
  args: { rows: v.array(importRow), ownerId: v.optional(v.id("users")) },
  returns: v.object({
    added: v.number(),
    contactsAdded: v.number(),
    alreadyThere: v.number(),
    touchesLogged: v.number(),
    problems: v.array(v.object({ company: v.string(), reason: v.string() })),
  }),
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    if (args.rows.length > 100) throw new ConvexError("Import up to 100 rows at a time.");
    if (args.ownerId && !(await ctx.db.get("users", args.ownerId))) throw new ConvexError("That person no longer exists.");
    let added = 0;
    let contactsAdded = 0;
    let alreadyThere = 0;
    let touchesLogged = 0;
    const problems: { company: string; reason: string }[] = [];

    for (const row of args.rows) {
      try {
        const name = companyName(row.company);
        const nameKey = name.toLowerCase();
        // A list with only email addresses still gets contacts: the name is
        // worked out from the address ("priya.shah@…" → "Priya Shah").
        const contactName = row.contactName?.trim() || (row.contactEmail?.trim() ? nameFromEmail(row.contactEmail.trim()) : "");
        const contact = contactName
          ? cleanContact({
              name: contactName,
              title: row.contactTitle,
              email: row.contactEmail,
              phone: row.contactPhone,
              linkedin: row.contactLinkedin,
            })
          : null;
        const contactedAt = pastDay(row.contactedOn, "Contacted on");
        if (row.followUpOn) checkDate(row.followUpOn, "Follow up on");
        const note = text(row.notes, "Notes", 2000);
        const now = Date.now();
        let prospect = await ctx.db
          .query("prospects")
          .withIndex("by_nameKey", (q) => q.eq("nameKey", nameKey))
          .first();
        if (prospect) {
          alreadyThere++;
        } else {
          const prospectId = await ctx.db.insert("prospects", {
            name,
            nameKey,
            industry: text(row.industry, "Industry", 100),
            location: text(row.location, "Location", 100),
            size: text(row.size, "Company size", 50),
            website: webUrl(row.website, "Website"),
            source: text(row.source, "Source", 100) ?? "Imported",
            hiringNeeds: text(row.hiringNeeds, "Hiring needs", 2000),
            notes: note,
            priority: "normal",
            stage: "to_contact",
            ownerId: args.ownerId ?? userId,
            createdBy: userId,
            createdAt: now,
            updatedAt: now,
          });
          await logActivity(ctx, prospectId, userId, { kind: "change", text: "Imported from a spreadsheet", toStage: "to_contact" });
          prospect = await ctx.db.get("prospects", prospectId);
          added++;
        }
        if (prospect && note && !prospect.notes) {
          await ctx.db.patch("prospects", prospect._id, { notes: note });
          prospect = await ctx.db.get("prospects", prospect._id);
        }
        if (prospect && contactedAt !== undefined) {
          const who = contact ? ` to ${contact.name}` : "";
          if (await recordTouch(ctx, prospect, userId, "email", note ?? `Sent${who} (imported from sent box)`, contactedAt)) {
            touchesLogged++;
          }
          // Follow-up: the date given, or a week after the email. An
          // existing follow-up is only ever moved later, never earlier.
          const followUp = row.followUpOn ?? plusDays(row.contactedOn!, 7);
          const fresh = await ctx.db.get("prospects", prospect._id);
          if (fresh && !fresh.followUpDate && fresh.stage !== "won" && fresh.stage !== "lost") {
            await ctx.db.patch("prospects", prospect._id, { followUpDate: followUp });
          } else if (fresh && row.followUpOn && fresh.followUpDate && row.followUpOn > fresh.followUpDate) {
            await ctx.db.patch("prospects", prospect._id, { followUpDate: row.followUpOn });
          }
          prospect = await ctx.db.get("prospects", prospect._id);
        } else if (prospect && note) {
          // Skip a note that's already there, so re-importing doesn't repeat it.
          const recent = await ctx.db
            .query("prospectActivity")
            .withIndex("by_prospectId_and_createdAt", (q) => q.eq("prospectId", prospect!._id))
            .order("desc")
            .take(200);
          if (!recent.some((a) => a.kind === "note" && a.text === note)) {
            await logActivity(ctx, prospect._id, userId, { kind: "note", text: note });
          }
        }
        if (contact && prospect) {
          const contacts = await ctx.db
            .query("prospectContacts")
            .withIndex("by_prospectId", (q) => q.eq("prospectId", prospect._id))
            .take(200);
          const same = contacts.some(
            (c) => (contact.email && c.email === contact.email) || c.name.toLowerCase() === contact.name.toLowerCase(),
          );
          if (!same && contacts.length < 200) {
            await ctx.db.insert("prospectContacts", {
              prospectId: prospect._id,
              ...contact,
              isPrimary: contacts.length === 0,
              createdAt: now,
            });
            contactsAdded++;
          }
        }
      } catch (err) {
        problems.push({
          company: row.company.slice(0, 100) || "(no company name)",
          reason: err instanceof ConvexError && typeof err.data === "string" ? err.data : "Couldn't import this row.",
        });
      }
    }
    return { added, contactsAdded, alreadyThere, touchesLogged, problems };
  },
});

// ---------- Email templates ----------
// Templates are filled in on screen and opened in the person's own email
// app — the portal never sends outreach emails itself, so cold emails can't
// hurt the reputation of Netlink's everyday email.

export const saveTemplate = mutation({
  args: { templateId: v.optional(v.id("outreachTemplates")), name: v.string(), subject: v.string(), body: v.string() },
  returns: v.id("outreachTemplates"),
  handler: async (ctx, args) => {
    const userId = await requireRecruiter(ctx);
    const name = text(args.name, "Template name", 80);
    const subject = text(args.subject, "Subject", 200);
    const body = text(args.body, "Email text", 5000);
    if (!name || !subject || !body) throw new ConvexError("Fill in the name, subject and email text.");
    const fields = { name, subject, body, updatedBy: userId, updatedAt: Date.now() };
    if (args.templateId) {
      if (!(await ctx.db.get("outreachTemplates", args.templateId))) throw new ConvexError("This template was deleted.");
      await ctx.db.replace("outreachTemplates", args.templateId, fields);
      return args.templateId;
    }
    const count = (await ctx.db.query("outreachTemplates").take(200)).length;
    if (count >= 200) throw new ConvexError("You can have up to 200 templates.");
    return await ctx.db.insert("outreachTemplates", fields);
  },
});

export const deleteTemplate = mutation({
  args: { templateId: v.id("outreachTemplates") },
  handler: async (ctx, args) => {
    await requireRecruiter(ctx);
    if (await ctx.db.get("outreachTemplates", args.templateId)) await ctx.db.delete("outreachTemplates", args.templateId);
  },
});

// ---------- Daily reminder (see crons.ts) ----------

// Each morning: for every open company whose follow-up / check-back date
// has arrived, a bell alert and one email per owner (or the whole team if
// nobody owns it). Each date is reminded about once.
export const sendFollowUpReminders = internalMutation({
  args: {},
  handler: async (ctx) => {
    const today = indiaToday();
    const prospects = await ctx.db.query("prospects").order("desc").take(MAX_PROSPECTS);
    const due = prospects.filter(
      (p) =>
        p.followUpDate &&
        p.followUpDate <= today &&
        p.followUpRemindedFor !== p.followUpDate &&
        p.stage !== "won" &&
        p.stage !== "lost",
    );
    if (due.length === 0) return;

    const team = (await trackerPeople(ctx)).map((u) => u._id);
    const perPerson = new Map<Id<"users">, Doc<"prospects">[]>();
    for (const p of due) {
      for (const person of p.ownerId ? [p.ownerId] : team) {
        if (!perPerson.has(person)) perPerson.set(person, []);
        perPerson.get(person)!.push(p);
      }
      await ctx.db.patch("prospects", p._id, { followUpRemindedFor: p.followUpDate });
    }

    const now = Date.now();
    const when = (p: Doc<"prospects">) =>
      p.followUpDate === today ? "due today" : `was due ${prettyDate(p.followUpDate!)}`;
    for (const [person, list] of perPerson) {
      for (const p of list) {
        await ctx.db.insert("notifications", {
          userId: person,
          title: `${p.stage === "not_now" ? "Check back with" : "Follow up with"}: ${p.name}`,
          body: when(p)[0].toUpperCase() + when(p).slice(1),
          link: `/recruiter/outreach/${p._id}`,
          createdAt: now,
          read: false,
        });
      }
      const user = await ctx.db.get("users", person);
      if (!user?.email) continue;
      const items = list
        .map(
          (p) =>
            `<li><a href="${siteUrl()}/recruiter/outreach/${p._id}">${escapeHtml(p.name)}</a> — ${STAGE_LABEL[p.stage]}, ${when(p)}</li>`,
        )
        .join("");
      await queueEmail(ctx, {
        to: user.email,
        subject: `${list.length} outreach follow-up${list.length === 1 ? "" : "s"} due`,
        kind: "outreach_followups",
        html: layout({
          heading: "Outreach follow-ups due",
          paragraphs: [`These companies need a follow-up:<ul>${items}</ul>`],
          button: { label: "Open today's list", url: `${siteUrl()}/recruiter/outreach?view=today` },
        }),
      });
    }
  },
});
