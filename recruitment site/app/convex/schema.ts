import { defineSchema, defineTable } from "convex/server";
import { authTables } from "@convex-dev/auth/server";
import { v, type Infer } from "convex/values";

export const REQ_STATUSES = [
  "new",
  "working",
  "submitted",
  "interviewing",
  "on_hold",
  "filled",
  "closed",
  "cancelled",
] as const;
export type ReqStatus = (typeof REQ_STATUSES)[number];
export const reqStatusValidator = v.union(
  v.literal("new"),
  v.literal("working"),
  v.literal("submitted"),
  v.literal("interviewing"),
  v.literal("on_hold"),
  v.literal("filled"),
  v.literal("closed"),
  v.literal("cancelled"),
);

// New-business outreach (see outreach.ts): companies we approach to ask
// whether they have hiring needs. Separate from `clients`; a won prospect
// gets a matching `clients` row so its requirements flow into the tracker.
export const prospectStageValidator = v.union(
  v.literal("to_contact"),
  v.literal("contacted"),
  v.literal("replied"),
  v.literal("meeting"),
  v.literal("proposal"),
  v.literal("won"),
  v.literal("lost"),
  v.literal("not_now"),
);
export type ProspectStage = Infer<typeof prospectStageValidator>;

export const touchKindValidator = v.union(
  v.literal("email"),
  v.literal("call"),
  v.literal("linkedin"),
  v.literal("meeting"),
  v.literal("other"),
);

export default defineSchema({
  ...authTables,

  jobs: defineTable({
    title: v.string(),
    location: v.string(),
    experience: v.string(),
    salary: v.string(),
    description: v.string(),
    responsibilities: v.array(v.string()),
    skills: v.array(v.string()),
    status: v.union(v.literal("draft"), v.literal("published"), v.literal("closed"), v.literal("private")),
    slug: v.string(),
    createdBy: v.id("users"),
    // Populated by the JD Analyzer (Milestone 3). Empty/absent until then —
    // used by AI matching to score candidates against this job.
    mustHaveRequirements: v.optional(v.array(v.string())),
    niceToHaveRequirements: v.optional(v.array(v.string())),
    // Set when the description/responsibilities/skills are edited after
    // requirements were generated; cleared when requirements are saved or
    // re-analyzed.
    requirementsStale: v.optional(v.boolean()),
    // Requirement tracker (see tracker.ts). Separate from `status`, which is
    // only about who can see the job on the website. Absent on jobs created
    // before the tracker shipped — tracker.ts derives a default for those.
    clientId: v.optional(v.id("clients")),
    reqStatus: v.optional(reqStatusValidator),
    ownerId: v.optional(v.id("users")),
    followUpDate: v.optional(v.string()), // "YYYY-MM-DD"
    receivedOn: v.optional(v.string()), // "YYYY-MM-DD", the day the client sent it
    positions: v.optional(v.number()),
    priority: v.optional(v.union(v.literal("high"), v.literal("normal"))),
    trackerUpdatedAt: v.optional(v.number()),
    // The followUpDate a reminder was already sent for, so the daily sweep
    // never reminds twice about the same date.
    followUpRemindedFor: v.optional(v.string()),
  })
    .index("by_slug", ["slug"])
    .index("by_createdBy", ["createdBy"]),

  // A deduplicated (by email) candidate identity, shared across every job
  // they've applied to. Replaces the name/email/phone/linkedin fields that
  // used to live directly on `applications`.
  candidates: defineTable({
    name: v.string(),
    email: v.string(),
    phone: v.string(),
    linkedin: v.string(),
    // Populated by the Milestone 2 resume parser (recruiter-triggered, via
    // "Parse resume"). All optional/absent until a resume has been parsed.
    // Re-parsing only fills fields that are still empty — it never
    // overwrites a value the recruiter has already set or corrected, so a
    // manual fix survives a later re-parse (e.g. after a newer resume is
    // uploaded).
    currentTitle: v.optional(v.string()),
    totalExperienceYears: v.optional(v.number()),
    summary: v.optional(v.string()),
    skills: v.optional(v.array(v.string())),
    experience: v.optional(
      v.array(
        v.object({
          organization: v.string(),
          title: v.string(),
          dates: v.string(),
          bullets: v.array(v.string()),
        }),
      ),
    ),
    education: v.optional(
      v.array(
        v.object({
          degree: v.string(),
          institution: v.string(),
          dates: v.string(),
        }),
      ),
    ),
    noticePeriod: v.optional(v.string()),
    currentSalary: v.optional(v.string()),
    expectedSalary: v.optional(v.string()),
    location: v.optional(v.string()),
    parsedAt: v.optional(v.number()),
    // Kept in sync with name/currentTitle/skills on every write (see
    // buildSearchText in candidates.ts) so Milestone 5's search index has a
    // single field to search across all three.
    searchText: v.optional(v.string()),
    // Ticked by the candidate on the application form: may Netlink contact
    // them about other roles (the recruiter "Invite to apply" feature).
    contactConsent: v.optional(v.boolean()),
    contactConsentAt: v.optional(v.number()),
  })
    .index("by_email", ["email"])
    .searchIndex("search_candidates", { searchField: "searchText" }),

  applications: defineTable({
    jobId: v.id("jobs"),
    candidateId: v.id("candidates"),
    resumeStorageId: v.id("_storage"),
    // Rejection is tracked separately from stage (see `rejected` below) so
    // we don't lose which stage a candidate was rejected from.
    stage: v.union(
      v.literal("applied"),
      v.literal("ai_screened"),
      v.literal("shortlisted"),
      v.literal("interview"),
      v.literal("offer"),
      v.literal("hired"),
    ),
    rejected: v.optional(v.boolean()),
    netlinkResumeStorageId: v.optional(v.id("_storage")),
    netlinkResumeFileName: v.optional(v.string()),
    clientStatus: v.optional(v.union(v.literal("accepted"), v.literal("rejected"))),
    clientRejectionReason: v.optional(v.string()),
    clientRespondedAt: v.optional(v.number()),
    // Set together with clientStatus "accepted" — two proposed interview
    // slots the client offered, in their own local timezone (captured for
    // display since the *At fields themselves are plain UTC instants).
    // interviewSlotAt2 was added after interviewSlotAt already shipped, so
    // some already-accepted applications only have interviewSlotAt set.
    interviewSlotAt: v.optional(v.number()),
    interviewSlotAt2: v.optional(v.number()),
    interviewSlotTimezone: v.optional(v.string()),
    // Interview scheduling. The client proposes two slots (above); the
    // candidate picks one via a no-login link keyed by interviewToken.
    interviewStatus: v.optional(
      v.union(
        v.literal("awaiting_candidate"),
        v.literal("confirmed"),
        v.literal("needs_new_slots"),
        v.literal("cancelled"),
      ),
    ),
    interviewAt: v.optional(v.number()),
    interviewToken: v.optional(v.string()),
    candidateSlotNote: v.optional(v.string()),
    meetingLink: v.optional(v.string()),
    // Bumped on every change to a confirmed interview so calendar apps
    // replace the earlier invite instead of adding a second event.
    interviewSequence: v.optional(v.number()),
    hiredAt: v.optional(v.number()),
    // Requirement tracker: the day this candidate was sent to the client, and
    // the client's answer when it came by email rather than through the
    // client review link (that one is stored in clientStatus).
    submittedOn: v.optional(v.string()), // "YYYY-MM-DD"
    submissionResponse: v.optional(v.union(v.literal("shortlisted"), v.literal("rejected"))),
    // Added by a recruiter via "Log a candidate sent", not applied themselves.
    addedByRecruiter: v.optional(v.boolean()),
  })
    .index("by_jobId", ["jobId"])
    .index("by_candidateId", ["candidateId"])
    .index("by_interviewToken", ["interviewToken"])
    .index("by_jobId_and_candidateId", ["jobId", "candidateId"]),

  // Populated by AI matching (Milestone 3). Empty/unused until then.
  matches: defineTable({
    applicationId: v.id("applications"),
    jobId: v.id("jobs"),
    score: v.number(),
    strengths: v.array(v.string()),
    gaps: v.array(v.string()),
    evidence: v.string(),
    computedAt: v.number(),
  })
    .index("by_applicationId", ["applicationId"])
    .index("by_jobId", ["jobId"]),

  // Populated by the Kanban pipeline (Milestone 4). Empty/unused until then.
  stageHistory: defineTable({
    applicationId: v.id("applications"),
    fromStage: v.optional(v.string()),
    toStage: v.string(),
    changedBy: v.id("users"),
    changedAt: v.number(),
    note: v.optional(v.string()),
  }).index("by_applicationId", ["applicationId"]),

  shareLinks: defineTable({
    jobId: v.id("jobs"),
    token: v.string(),
    expiresAt: v.number(),
    createdBy: v.id("users"),
    // Optional — when set, the client is emailed the review link and gets
    // interview invites and hiring updates.
    clientEmail: v.optional(v.string()),
  })
    .index("by_token", ["token"])
    .index("by_jobId", ["jobId"]),

  recruiterProfiles: defineTable({
    userId: v.id("users"),
    email: v.string(),
    status: v.union(v.literal("pending"), v.literal("approved"), v.literal("rejected")),
    approvalToken: v.string(),
    // When the current approvalToken was issued; missing = issued at createdAt.
    approvalTokenIssuedAt: v.optional(v.number()),
    createdAt: v.number(),
    respondedAt: v.optional(v.number()),
  })
    .index("by_userId", ["userId"])
    .index("by_approvalToken", ["approvalToken"]),

  // Every email the app sends (or, with EMAIL_MODE=log, would have sent),
  // shown to recruiters on the Email log page. Bodies of sign-in code
  // emails are never stored.
  emailLog: defineTable({
    to: v.string(),
    subject: v.string(),
    kind: v.string(),
    html: v.optional(v.string()),
    hasAttachment: v.boolean(),
    status: v.union(v.literal("sent"), v.literal("failed"), v.literal("logged")),
    error: v.optional(v.string()),
    createdAt: v.number(),
  }).index("by_createdAt", ["createdAt"]),

  // In-app bell notifications, one row per recruiter per event.
  notifications: defineTable({
    userId: v.id("users"),
    title: v.string(),
    body: v.string(),
    link: v.string(),
    createdAt: v.number(),
    read: v.boolean(),
  })
    .index("by_userId_and_createdAt", ["userId", "createdAt"])
    .index("by_userId_and_read", ["userId", "read"]),

  // "Invite to apply" sent from a candidate's profile.
  invites: defineTable({
    candidateId: v.id("candidates"),
    jobId: v.id("jobs"),
    invitedBy: v.id("users"),
    message: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_candidateId", ["candidateId"])
    .index("by_jobId", ["jobId"]),

  // AI fit scores for a candidate against a job they have NOT applied to
  // (computed on demand in the invite pop-up). Scores for jobs they did
  // apply to live in `matches`.
  candidateJobScores: defineTable({
    candidateId: v.id("candidates"),
    jobId: v.id("jobs"),
    score: v.number(),
    evidence: v.string(),
    computedAt: v.number(),
  }).index("by_candidateId_and_jobId", ["candidateId", "jobId"]),

  // Recruiter <-> candidate chat, one thread per candidate.
  messages: defineTable({
    candidateId: v.id("candidates"),
    sender: v.union(v.literal("recruiter"), v.literal("candidate")),
    senderUserId: v.optional(v.id("users")),
    body: v.string(),
    createdAt: v.number(),
  }).index("by_candidateId_and_createdAt", ["candidateId", "createdAt"]),

  // Candidate portal sign-in: a 6-digit code emailed to the address they
  // applied with, exchanged for a session token. Candidates never get a
  // Convex Auth session, so they can't reach any recruiter-only function.
  candidateLoginCodes: defineTable({
    email: v.string(),
    codeHash: v.string(),
    expiresAt: v.number(),
    attempts: v.number(),
    createdAt: v.number(),
  }).index("by_email_and_createdAt", ["email", "createdAt"]),

  // Clients who send requirements (one per company).
  clients: defineTable({
    name: v.string(),
    nameKey: v.string(), // lowercased, single-spaced — for de-duplication
    createdAt: v.number(),
  }).index("by_nameKey", ["nameKey"]),

  // Requirement tracker history: status changes, notes, candidates sent.
  prospects: defineTable({
    name: v.string(),
    nameKey: v.string(), // lowercased, single-spaced — for de-duplication
    industry: v.optional(v.string()),
    location: v.optional(v.string()),
    size: v.optional(v.string()),
    website: v.optional(v.string()),
    source: v.optional(v.string()), // how we found them: LinkedIn, referral…
    hiringNeeds: v.optional(v.string()),
    priority: v.union(v.literal("high"), v.literal("normal")),
    stage: prospectStageValidator,
    ownerId: v.optional(v.id("users")),
    followUpDate: v.optional(v.string()), // "YYYY-MM-DD"
    followUpRemindedFor: v.optional(v.string()),
    lastTouchedAt: v.optional(v.number()), // last logged email/call/etc.
    lostReason: v.optional(v.string()),
    notes: v.optional(v.string()), // the one free-text box on the simple list
    clientId: v.optional(v.id("clients")), // set when won
    createdBy: v.optional(v.id("users")),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_nameKey", ["nameKey"]),

  prospectContacts: defineTable({
    prospectId: v.id("prospects"),
    name: v.string(),
    title: v.optional(v.string()),
    email: v.optional(v.string()),
    phone: v.optional(v.string()),
    linkedin: v.optional(v.string()),
    isPrimary: v.boolean(),
    createdAt: v.number(),
    // "Check contacts": a web search on the person, read by AI.
    lookupStatus: v.optional(
      v.union(
        v.literal("queued"),
        v.literal("running"),
        v.literal("current"), // still at the company, as far as search shows
        v.literal("left"), // search shows them somewhere else now
        v.literal("not_found"),
        v.literal("skipped"), // shared inbox like hr@ — nobody to look up
        v.literal("error"),
      ),
    ),
    lookupTitle: v.optional(v.string()),
    lookupLevel: v.optional(v.union(v.literal("decision_maker"), v.literal("other"), v.literal("unknown"))),
    lookupSummary: v.optional(v.string()),
    lookupSource: v.optional(v.string()),
    lookedUpAt: v.optional(v.number()),
  })
    .index("by_prospectId", ["prospectId"])
    .index("by_email", ["email"])
    .index("by_lookupStatus", ["lookupStatus"]),

  prospectActivity: defineTable({
    prospectId: v.id("prospects"),
    userId: v.optional(v.id("users")), // absent = done by the system
    kind: v.union(v.literal("change"), v.literal("note"), v.literal("touch")),
    touchKind: v.optional(touchKindValidator), // when kind = "touch"
    toStage: v.optional(prospectStageValidator), // when the stage changed
    text: v.string(),
    createdAt: v.number(),
  })
    .index("by_prospectId_and_createdAt", ["prospectId", "createdAt"])
    .index("by_createdAt", ["createdAt"]),

  // Weekly payments prospecting: banks to look at, one row per bank, so
  // each bank is only ever searched (and paid for) once.
  prospectTargets: defineTable({
    name: v.string(),
    nameKey: v.string(),
    country: v.string(), // ISO code, e.g. "GB"
    countryName: v.string(),
    domain: v.optional(v.string()),
    linkedinUrl: v.optional(v.string()), // the bank's LinkedIn company page
    status: v.union(v.literal("waiting"), v.literal("done")),
    peopleFound: v.optional(v.number()),
    contactsAdded: v.optional(v.number()),
    checkedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_nameKey", ["nameKey"])
    .index("by_linkedinUrl", ["linkedinUrl"])
    .index("by_status_and_createdAt", ["status", "createdAt"]),

  // One row per weekly run: what it looked at and what it spent.
  prospectingRuns: defineTable({
    bankLimit: v.optional(v.number()), // set for small test runs
    startedAt: v.number(),
    banksChecked: v.number(),
    banksFoundNew: v.number(),
    peopleFound: v.number(),
    contactsAdded: v.number(),
    creditsUsed: v.number(),
    countries: v.array(v.string()),
    note: v.optional(v.string()),
  }).index("by_startedAt", ["startedAt"]),

  // Where the bank search left off in each country (one row).
  prospectingState: defineTable({
    countryIndex: v.number(),
    cursors: v.record(v.string(), v.string()), // country code → next page
    finished: v.array(v.string()), // countries with no more banks to find
  }),

  outreachTemplates: defineTable({
    name: v.string(),
    subject: v.string(),
    body: v.string(),
    updatedBy: v.optional(v.id("users")),
    updatedAt: v.number(),
  }),

  jobActivity: defineTable({
    jobId: v.id("jobs"),
    userId: v.optional(v.id("users")), // absent = done by the system
    kind: v.union(v.literal("change"), v.literal("note"), v.literal("submission")),
    text: v.string(),
    createdAt: v.number(),
  }).index("by_jobId_and_createdAt", ["jobId", "createdAt"]),

  candidateSessions: defineTable({
    candidateId: v.id("candidates"),
    tokenHash: v.string(),
    expiresAt: v.number(),
  }).index("by_tokenHash", ["tokenHash"]),
});
