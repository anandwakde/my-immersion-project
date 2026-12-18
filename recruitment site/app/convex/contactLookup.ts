// Outreach "Check contacts": for each email address, search the web for the
// person (name + company, the way you'd Google them by hand), then have AI
// read only the search-result snippets and say: are they still at the
// company, what's their job title, and are they a decision-maker.
// LinkedIn pages themselves are never opened — only what Google shows.

import { ConvexError, v } from "convex/values";
import { env, internalAction, internalMutation, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireRecruiter } from "./tracker";

const BATCH = 5; // contacts per run; each run schedules the next
const MAX_PER_CLICK = 1000; // caps what one click can spend

type Result = {
  status: "current" | "left" | "not_found";
  title: string;
  level: "decision_maker" | "other" | "unknown";
  summary: string;
  sourceUrl: string;
};

// "priya.shah@x.com" → ["Priya", "Shah"]. Shared inboxes (hr@, iso20022@,
// payments.ops@) aren't a person, so they return null.
const NOT_A_PERSON = /^(info|hr|admin|support|contact|sales|team|office|enquiries|inquiries|ops|operations|payments|mail|careers|jobs|help|service|no-?reply|treasury|swift|iso\d*|pmo|it|finance|accounts|marketing|media|press|legal|compliance|risk|security)$/i;
export function personFromEmail(email: string): { first: string; last: string } | null {
  const parts = (email.split("@")[0] ?? "").split(/[._-]+/).filter(Boolean);
  if (parts.length < 2 || !parts.every((w) => /^[a-z]{2,}$/i.test(w)) || parts.some((w) => NOT_A_PERSON.test(w))) return null;
  const cap = (w: string) => w[0].toUpperCase() + w.slice(1).toLowerCase();
  return { first: cap(parts[0]), last: cap(parts[parts.length - 1]) };
}

// "ext.asia.bnpparibas.com" → "bnpparibas"; "arabbank.com.au" → "arabbank".
function companyWord(domain: string) {
  const labels = domain.toLowerCase().split(".").filter((l) => !["www", "ext", "mail", "email"].includes(l));
  const generic = new Set(["com", "co", "net", "org", "gov", "edu", "au", "uk", "jp", "in", "tw", "sg", "hk", "nz", "cn", "io"]);
  const meaningful = labels.filter((l) => !generic.has(l));
  return meaningful[meaningful.length - 1] ?? labels[0] ?? domain;
}

// ---------- Start / progress (called from the page) ----------

export const start = mutation({
  args: { prospectId: v.optional(v.id("prospects")), recheck: v.optional(v.boolean()) },
  returns: v.object({ queued: v.number() }),
  handler: async (ctx, args) => {
    await requireRecruiter(ctx);
    if (!env.SERPER_API_KEY) throw new ConvexError("The web-search key (SERPER_API_KEY) isn't set up yet.");
    if (!env.OPENAI_API_KEY) throw new ConvexError("The AI key (OPENAI_API_KEY) isn't set up yet.");
    const prospects: Doc<"prospects">[] = args.prospectId
      ? [await ctx.db.get("prospects", args.prospectId)].filter((p): p is Doc<"prospects"> => p !== null)
      : await ctx.db.query("prospects").take(2000);
    let queued = 0;
    for (const p of prospects) {
      if (queued >= MAX_PER_CLICK) break;
      const contacts = await ctx.db
        .query("prospectContacts")
        .withIndex("by_prospectId", (q) => q.eq("prospectId", p._id))
        .take(200);
      for (const c of contacts) {
        if (queued >= MAX_PER_CLICK) break;
        if (!c.email) continue;
        const done = c.lookupStatus !== undefined && c.lookupStatus !== "error";
        if (c.lookupStatus === "queued" || c.lookupStatus === "running" || (done && !args.recheck)) continue;
        await ctx.db.patch("prospectContacts", c._id, { lookupStatus: "queued" });
        queued++;
      }
    }
    if (queued > 0) await ctx.scheduler.runAfter(0, internal.contactLookup.processQueue, {});
    return { queued };
  },
});

export const progress = query({
  args: {},
  returns: v.union(v.null(), v.object({ waiting: v.number() })),
  handler: async (ctx) => {
    try {
      await requireRecruiter(ctx);
    } catch {
      return null;
    }
    const queued = await ctx.db.query("prospectContacts").withIndex("by_lookupStatus", (q) => q.eq("lookupStatus", "queued")).take(1001);
    const running = await ctx.db.query("prospectContacts").withIndex("by_lookupStatus", (q) => q.eq("lookupStatus", "running")).take(50);
    return { waiting: queued.length + running.length };
  },
});

// ---------- Background work ----------

export const claimBatch = internalMutation({
  args: {},
  returns: v.array(v.object({ contactId: v.id("prospectContacts"), email: v.string(), name: v.string(), company: v.string() })),
  handler: async (ctx) => {
    const batch = await ctx.db.query("prospectContacts").withIndex("by_lookupStatus", (q) => q.eq("lookupStatus", "queued")).take(BATCH);
    const out = [];
    for (const c of batch) {
      await ctx.db.patch("prospectContacts", c._id, { lookupStatus: "running" });
      const p = await ctx.db.get("prospects", c.prospectId);
      out.push({ contactId: c._id, email: c.email ?? "", name: c.name, company: p?.name ?? "" });
    }
    return out;
  },
});

export const saveResult = internalMutation({
  args: {
    contactId: v.id("prospectContacts"),
    status: v.union(v.literal("current"), v.literal("left"), v.literal("not_found"), v.literal("skipped"), v.literal("error")),
    title: v.optional(v.string()),
    level: v.optional(v.union(v.literal("decision_maker"), v.literal("other"), v.literal("unknown"))),
    summary: v.optional(v.string()),
    source: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const c = await ctx.db.get("prospectContacts", a.contactId);
    if (!c) return null;
    await ctx.db.patch("prospectContacts", a.contactId, {
      lookupStatus: a.status,
      lookupTitle: a.title?.slice(0, 150) || undefined,
      lookupLevel: a.level,
      lookupSummary: a.summary?.slice(0, 500) || undefined,
      lookupSource: a.source && /^https?:\/\//.test(a.source) ? a.source.slice(0, 500) : undefined,
      lookedUpAt: Date.now(),
      // Fill the job title if we didn't have one.
      ...(c.title || !a.title || a.status !== "current" ? {} : { title: a.title.slice(0, 100) }),
    });
    return null;
  },
});

export const processQueue = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const batch = await ctx.runMutation(internal.contactLookup.claimBatch, {});
    if (batch.length === 0) return null;
    await Promise.all(
      batch.map(async (c) => {
        try {
          const person = personFromEmail(c.email);
          if (!person) {
            await ctx.runMutation(internal.contactLookup.saveResult, {
              contactId: c.contactId as Id<"prospectContacts">,
              status: "skipped",
              summary: "Shared inbox, not a person.",
            });
            return;
          }
          const r = await lookUp(person, c.email, c.company);
          await ctx.runMutation(internal.contactLookup.saveResult, {
            contactId: c.contactId,
            status: r.status,
            title: r.title,
            level: r.level,
            summary: r.summary,
            source: r.sourceUrl,
          });
        } catch (err) {
          console.error("lookup failed", c.email, err);
          await ctx.runMutation(internal.contactLookup.saveResult, {
            contactId: c.contactId,
            status: "error",
            summary: err instanceof Error ? err.message.slice(0, 200) : "Lookup failed",
          });
        }
      }),
    );
    await ctx.scheduler.runAfter(0, internal.contactLookup.processQueue, {});
    return null;
  },
});

async function lookUp(person: { first: string; last: string }, email: string, company: string): Promise<Result> {
  const word = companyWord(company);
  const q = `"${person.first} ${person.last}" ${word}`;
  const res = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: { "X-API-KEY": env.SERPER_API_KEY ?? "", "Content-Type": "application/json" },
    body: JSON.stringify({ q, num: 8 }),
  });
  if (!res.ok) throw new Error(`Web search failed (${res.status})`);
  const data = (await res.json()) as { organic?: { title?: string; link?: string; snippet?: string }[] };
  const hits = (data.organic ?? []).slice(0, 8);
  if (hits.length === 0) return { status: "not_found", title: "", level: "unknown", summary: "No search results.", sourceUrl: "" };

  const ai = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `You help a recruitment agency decide who to email. You get Google search results (title, snippet, link) for a person whose work email is known. Decide from the snippets ONLY — do not guess beyond them.

Return JSON with:
- "status": "current" if the snippets show this person works at the company of the email domain now; "left" if they show the same person (same name, plausibly same career) now at a different employer, or say "former"/"ex-"; "not_found" if no snippet is clearly about this person.
- "title": their current job title as shown (empty string if unknown).
- "level": "decision_maker" for C-level (CEO, CFO, CTO, COO, CIO, CHRO…), Founder, Partner, Managing Director, General Manager, VP / Vice President, Director, Head of …, or Country/Regional lead; "other" for everyone else (managers, leads, analysts, engineers, specialists, consultants); "unknown" if no title.
- "summary": one short sentence, e.g. "LinkedIn: Head of Payments at ANZ, Melbourne."
- "sourceUrl": the link of the snippet you relied on most (empty if none).
Be careful with common names: if snippets could be different people, prefer "not_found".`,
        },
        {
          role: "user",
          content: JSON.stringify({ person: `${person.first} ${person.last}`, email, companyDomain: company, results: hits }),
        },
      ],
    }),
  });
  if (!ai.ok) throw new Error(`AI check failed (${ai.status})`);
  const completion = (await ai.json()) as { choices?: { message?: { content?: string } }[] };
  const parsed = JSON.parse(completion.choices?.[0]?.message?.content ?? "{}") as Partial<Result>;
  const status = parsed.status === "current" || parsed.status === "left" ? parsed.status : "not_found";
  const level = parsed.level === "decision_maker" || parsed.level === "other" ? parsed.level : "unknown";
  return {
    status,
    title: typeof parsed.title === "string" ? parsed.title : "",
    level,
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
    sourceUrl: typeof parsed.sourceUrl === "string" ? parsed.sourceUrl : "",
  };
}
