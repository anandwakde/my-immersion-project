// Weekly payments prospecting for Netlink Testlabs (SWIFT testing, Swift
// Alliance Cloud, ISO 20022 Translator).
//
// Every Monday this finds large banks around the world (a few countries a
// week), looks for the people who run payments there, and adds to the
// outreach list only those whose work email is confirmed at that bank.
// Nothing is ever emailed to them: the team writes to them by hand.
//
// It runs on Firecrawl (BlitzAPI data), which costs credits, so it has a hard
// cap per week and searches each bank only once ever (prospectTargets).
// One bank is handled per step, and each step schedules the next, so no
// single step runs long.

import { ConvexError, v } from "convex/values";
import { env, internalAction, internalMutation, internalQuery, query, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { escapeHtml, layout, queueEmail, siteUrl } from "./email";
import { requireRecruiter } from "./tracker";

const FIRECRAWL_URL = "https://api.firecrawl.dev/v2/alexandria";
const SOURCE = "Payments prospecting (weekly)";
const WORST_CASE_PER_BANK = 7; // LinkedIn page 1 + people 3 + emails 3

// Large-bank markets, India left out for now. Each week starts where the
// last one stopped. PROSPECTING_COUNTRIES replaces this list.
const COUNTRIES: Record<string, string> = {
  GB: "United Kingdom", DE: "Germany", CH: "Switzerland", ES: "Spain", AU: "Australia",
  AE: "United Arab Emirates", SA: "Saudi Arabia", QA: "Qatar", BH: "Bahrain", KW: "Kuwait", OM: "Oman",
  SG: "Singapore", HK: "Hong Kong", MY: "Malaysia", ID: "Indonesia", TH: "Thailand", PH: "Philippines", VN: "Vietnam",
  JP: "Japan", KR: "South Korea", NZ: "New Zealand",
  FR: "France", NL: "Netherlands", BE: "Belgium", LU: "Luxembourg", IE: "Ireland", IT: "Italy", PT: "Portugal",
  AT: "Austria", SE: "Sweden", NO: "Norway", DK: "Denmark", FI: "Finland", PL: "Poland", CZ: "Czechia", GR: "Greece", TR: "Turkey",
  US: "United States", CA: "Canada", MX: "Mexico", BR: "Brazil", CL: "Chile", CO: "Colombia",
  ZA: "South Africa", NG: "Nigeria", KE: "Kenya", EG: "Egypt", MA: "Morocco",
  PK: "Pakistan", BD: "Bangladesh", LK: "Sri Lanka",
};

const TOP_TITLES = [
  "Head of Payments", "Payments Director", "Director of Payments", "Head of Payment Operations", "Head of SWIFT",
  "ISO 20022", "Head of Correspondent Banking", "Head of Transaction Banking", "Head of Cash Management",
  "Leiter Zahlungsverkehr", "Director de Medios de Pago", "Responsable des paiements", "Directeur des paiements",
];
const ANY_PAYMENTS_TITLES = ["Payments", "Zahlungsverkehr", "Pagos", "Paiements", "Pagamenti", "SWIFT", "Cash Management"];
const NEVER_TITLES = ["Analyst", "Intern", "Assistant", "Associate", "Audit", "Trainee", "Werkstudent", "Sachbearbeiter", "Student"];

// A decision-maker title, about payments, not a back-office or sales role.
const SENIOR = /\b(head|director|directora|directeur|directrice|leiter|leiterin|leitung|managing|executive|chief|gruppenleiter|abteilungsleiter|bereichsleiter|subdirector|general manager|vp|vice president)\b/i;
const NOT_A_BUYER = /specialist|spezialist|experte|expert|sachbearbeiter|officer|trader|t[eé]cnico|support|administrat|advisor|sales|compliance|fraud|fraude|finance -|acquisition|audit|risk|recruit|talent|hr\b|human resources|marketing|legal/i;
const ABOUT_PAYMENTS = /payment|zahlungsverkehr|pago|paiement|pagament|swift|iso ?20022|cash management|transaction banking|correspondent|clearing|treasury/i;

export function isBuyer(title: string | undefined | null) {
  const t = title ?? "";
  return SENIOR.test(t) && ABOUT_PAYMENTS.test(t) && !NOT_A_BUYER.test(t);
}

function nameKeyOf(name: string) {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

function cleanLinkedin(url: string | undefined | null) {
  if (!url) return undefined;
  let u = url.trim().toLowerCase().replace(/\/+$/, "").replace(/^http:/, "https:");
  try {
    u = decodeURIComponent(u);
  } catch {
    // keep as is
  }
  return u.replace("://linkedin.com", "://www.linkedin.com");
}

function numberSetting(value: string | undefined, fallback: number, max: number) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : fallback;
}

function settings() {
  const countries = (env.PROSPECTING_COUNTRIES ?? "")
    .split(",")
    .map((c) => c.trim().toUpperCase())
    .filter((c) => c.length === 2 && c !== "IN");
  return {
    banksPerWeek: numberSetting(env.PROSPECTING_BANKS_PER_WEEK, 30, 50),
    // Firecrawl's free plan gives 1,000 credits a month. Even a month with
    // five Mondays stays under it: 5 x 180 = 900.
    maxCredits: numberSetting(env.PROSPECTING_MAX_CREDITS, 180, 190),
    paused: env.PROSPECTING_PAUSED === "1",
    countries: countries.length > 0 ? countries : Object.keys(COUNTRIES),
  };
}

// ---------- Firecrawl ----------

type CallResult = { data: any; credits: number };

async function firecrawl(provider: string, capability: string, options: Record<string, unknown>): Promise<CallResult> {
  const key = env.FIRECRAWL_API_KEY;
  if (!key) throw new Error("FIRECRAWL_API_KEY isn't set.");
  const send = () =>
    fetch(FIRECRAWL_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ provider, capability, options }),
    });
  let res = await send();
  // The free plan allows few requests a minute: wait and try again.
  for (let i = 0; i < 2 && res.status === 429; i++) {
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    res = await send();
  }
  if (res.status === 429) throw new Error(`Firecrawl ${capability}: 429 too many requests`);
  const body: any = await res.json().catch(() => null);
  if (!res.ok || body?.success === false) {
    const why = body?.error ?? body?.message ?? `HTTP ${res.status}`;
    throw new Error(`Firecrawl ${capability}: ${typeof why === "string" ? why : JSON.stringify(why)}`.slice(0, 300));
  }
  // The answer is either flat ({ data: {...} }) or wrapped like the
  // scrape endpoint ({ data: { alexandria: [{ data }] } }).
  const wrapped = body?.data?.alexandria?.[0];
  if (wrapped?.error) throw new Error(`Firecrawl ${capability}: ${JSON.stringify(wrapped.error).slice(0, 300)}`);
  const data = wrapped?.data ?? body?.data ?? body;
  const credits = Number(body?.creditsCost ?? body?.data?.creditsCost ?? body?.creditsUsed);
  return { data, credits: Number.isFinite(credits) ? credits : -1 };
}

// ---------- Weekly start (cron) ----------

export const weeklyStart = internalMutation({
  args: {},
  handler: async (ctx) => {
    const s = settings();
    if (s.paused || !env.FIRECRAWL_API_KEY) return null;
    // Never two runs at once. (The cron itself is weekly; a small test run
    // earlier in the week must not cancel Monday's.)
    const last = await ctx.db.query("prospectingRuns").withIndex("by_startedAt").order("desc").first();
    if (last && Date.now() - last.startedAt < 12 * 60 * 60 * 1000) return null;
    const runId = await ctx.db.insert("prospectingRuns", {
      startedAt: Date.now(),
      banksChecked: 0,
      banksFoundNew: 0,
      peopleFound: 0,
      contactsAdded: 0,
      creditsUsed: 0,
      countries: [],
    });
    await ctx.scheduler.runAfter(0, internal.prospecting.refill, { runId });
    return runId;
  },
});

// ---------- Find new banks when the waiting list is short ----------

export const refill = internalAction({
  args: { runId: v.id("prospectingRuns"), banks: v.optional(v.number()) },
  handler: async (ctx, { runId, banks: limit }) => {
    const s = settings();
    const wanted = Math.min(limit ?? s.banksPerWeek, s.banksPerWeek);
    let waiting: number = await ctx.runQuery(internal.prospecting.waitingCount, {});
    let credits = 0;
    let found = 0;
    const tried: string[] = [];
    // Up to 4 country pages a week, 10 banks a page (1 credit per bank).
    for (let i = 0; i < 4 && waiting < wanted && credits + 10 <= s.maxCredits / 3; i++) {
      const next = await ctx.runQuery(internal.prospecting.nextCountry, { countries: s.countries });
      if (!next) break;
      tried.push(next.country);
      let page: CallResult;
      try {
        page = await firecrawl("blitzapi", "companies/search", {
          company: {
            industry: { include: ["Banking"] },
            hq: { country_code: [next.country] },
            employee_range: ["1001-5000", "5001-10000", "10001+"],
          },
          max_results: 10,
          ...(next.cursor ? { cursor: next.cursor } : {}),
        });
      } catch (err) {
        await ctx.runMutation(internal.prospecting.noteRun, { runId, note: String(err).slice(0, 300) });
        break;
      }
      const results: any[] = page.data?.results ?? [];
      credits += page.credits >= 0 ? page.credits : results.length;
      const banks = results
        .filter((r) => r?.name && r?.linkedin_url)
        .map((r) => ({
          name: String(r.name).slice(0, 100),
          country: next.country,
          countryName: COUNTRIES[next.country] ?? r.hq?.country_name ?? next.country,
          domain: r.domain ? String(r.domain).slice(0, 100) : undefined,
          linkedinUrl: String(r.linkedin_url),
        }));
      const added: number = await ctx.runMutation(internal.prospecting.addTargets, {
        banks,
        country: next.country,
        cursor: results.length > 0 && page.data?.cursor ? String(page.data.cursor) : undefined,
      });
      found += added;
      waiting += added;
    }
    await ctx.runMutation(internal.prospecting.addToRun, {
      runId,
      creditsUsed: credits,
      banksFoundNew: found,
      countries: tried,
    });
    await ctx.scheduler.runAfter(0, internal.prospecting.step, { runId });
  },
});

export const waitingCount = internalQuery({
  args: {},
  handler: async (ctx) =>
    (await ctx.db.query("prospectTargets").withIndex("by_status_and_createdAt", (q) => q.eq("status", "waiting")).take(500))
      .length,
});

export const nextCountry = internalQuery({
  args: { countries: v.array(v.string()) },
  handler: async (ctx, { countries }) => {
    const state = await ctx.db.query("prospectingState").first();
    const finished = new Set(state?.finished ?? []);
    const open = countries.filter((c) => !finished.has(c));
    if (open.length === 0) return null;
    const country = open[(state?.countryIndex ?? 0) % open.length];
    return { country, cursor: state?.cursors[country] };
  },
});

export const addTargets = internalMutation({
  args: {
    banks: v.array(
      v.object({
        name: v.string(),
        country: v.string(),
        countryName: v.string(),
        domain: v.optional(v.string()),
        linkedinUrl: v.optional(v.string()),
        status: v.optional(v.union(v.literal("waiting"), v.literal("done"))),
      }),
    ),
    country: v.optional(v.string()), // the country this page was for
    cursor: v.optional(v.string()), // its next page; absent = no more banks there
  },
  handler: async (ctx, args) => {
    let added = 0;
    for (const b of args.banks) {
      const nameKey = nameKeyOf(b.name);
      const linkedinUrl = cleanLinkedin(b.linkedinUrl);
      const byName = await ctx.db.query("prospectTargets").withIndex("by_nameKey", (q) => q.eq("nameKey", nameKey)).first();
      const byLink = linkedinUrl
        ? await ctx.db.query("prospectTargets").withIndex("by_linkedinUrl", (q) => q.eq("linkedinUrl", linkedinUrl)).first()
        : null;
      if (byName || byLink) continue;
      await ctx.db.insert("prospectTargets", {
        name: b.name.trim(),
        nameKey,
        country: b.country,
        countryName: b.countryName,
        domain: b.domain?.replace(/^www\./, ""),
        linkedinUrl,
        status: b.status ?? "waiting",
        createdAt: Date.now(),
      });
      added++;
    }
    if (args.country) {
      const state = await ctx.db.query("prospectingState").first();
      const cursors = { ...(state?.cursors ?? {}) };
      const finished = new Set(state?.finished ?? []);
      if (args.cursor) cursors[args.country] = args.cursor;
      else {
        delete cursors[args.country];
        finished.add(args.country);
      }
      const fields = { countryIndex: (state?.countryIndex ?? 0) + 1, cursors, finished: [...finished] };
      if (state) await ctx.db.patch("prospectingState", state._id, fields);
      else await ctx.db.insert("prospectingState", fields);
    }
    return added;
  },
});

// ---------- One bank per step ----------

export const runStatus = internalQuery({
  args: { runId: v.id("prospectingRuns") },
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get("prospectingRuns", runId);
    const next = await ctx.db
      .query("prospectTargets")
      .withIndex("by_status_and_createdAt", (q) => q.eq("status", "waiting"))
      .first();
    return { run, next };
  },
});

export const alreadyDone = internalQuery({
  args: { linkedinUrl: v.string() },
  handler: async (ctx, { linkedinUrl }) => {
    const same = await ctx.db
      .query("prospectTargets")
      .withIndex("by_linkedinUrl", (q) => q.eq("linkedinUrl", linkedinUrl))
      .take(20);
    return same.some((t) => t.status === "done");
  },
});

type Found = { name: string; title: string; email: string; linkedin: string };

export const step = internalAction({
  args: { runId: v.id("prospectingRuns") },
  handler: async (ctx, { runId }) => {
    const s = settings();
    const { run, next } = await ctx.runQuery(internal.prospecting.runStatus, { runId });
    if (!run) return;
    const wanted = Math.min(run.bankLimit ?? s.banksPerWeek, s.banksPerWeek);
    const outOfBudget = run.creditsUsed + WORST_CASE_PER_BANK > s.maxCredits;
    if (!next || s.paused || run.banksChecked >= wanted || outOfBudget) {
      await ctx.runMutation(internal.prospecting.finish, { runId });
      return;
    }

    let credits = 0;
    let people = 0;
    const found: Found[] = [];
    let linkedinUrl = next.linkedinUrl;
    try {
      // 1. The bank's LinkedIn page, if we don't have it yet.
      if (!linkedinUrl && next.domain) {
        const r = await firecrawl("blitzapi", "companies/domain-to-linkedin", { domain: next.domain });
        credits += r.credits >= 0 ? r.credits : 1;
        linkedinUrl = cleanLinkedin(r.data?.company_linkedin_url ?? r.data?.linkedin_url);
      }
      // The same bank may already be done under another name.
      const repeat: boolean = linkedinUrl
        ? await ctx.runQuery(internal.prospecting.alreadyDone, { linkedinUrl })
        : false;
      if (linkedinUrl && !repeat) {
        // 2. Up to 3 payments leaders, senior titles first.
        const r = await firecrawl("blitzapi", "people/waterfall", {
          company_linkedin_url: linkedinUrl,
          max_results: 3,
          cascade: [
            { include_title: TOP_TITLES, exclude_title: NEVER_TITLES },
            { include_title: ANY_PAYMENTS_TITLES, exclude_title: NEVER_TITLES },
          ],
        });
        const results: any[] = r.data?.results ?? [];
        credits += r.credits >= 0 ? r.credits : results.length;
        people = results.length;
        for (const hit of results) {
          const p = hit?.person;
          if (!p?.linkedin_url || !p?.full_name) continue;
          const current = (p.experiences ?? []).find((e: any) => e?.job_is_current) ?? {};
          const title: string = current.job_title || p.headline || "";
          if (!isBuyer(title)) continue; // not a decision-maker about payments
          // 3. Their work email. A miss costs nothing.
          const e = await firecrawl("blitzapi", "people/email", { person_linkedin_url: p.linkedin_url });
          if (!e.data?.found || !e.data?.email) continue;
          credits += e.credits >= 0 ? e.credits : 1;
          // Genuine = the address belongs to this bank, not an old employer.
          const mine = (e.data.all_emails ?? []).find(
            (a: any) => a?.email === e.data.email && cleanLinkedin(a?.company_linkedin_url) === linkedinUrl,
          );
          if (!mine) continue;
          found.push({
            name: String(p.full_name).slice(0, 100),
            title: title.slice(0, 100),
            email: String(e.data.email).toLowerCase(),
            linkedin: String(p.linkedin_url),
          });
        }
      }
    } catch (err) {
      await ctx.runMutation(internal.prospecting.noteRun, { runId, note: String(err).slice(0, 300) });
      // A failing key, an empty account or the speed limit: stop for this
      // week. The bank stays on the waiting list.
      if (/401|402|403|429|credit|unauthor|payment/i.test(String(err))) {
        await ctx.runMutation(internal.prospecting.addToRun, { runId, creditsUsed: credits });
        await ctx.runMutation(internal.prospecting.finish, { runId });
        return;
      }
    }

    await ctx.runMutation(internal.prospecting.saveBank, {
      runId,
      targetId: next._id,
      linkedinUrl,
      people,
      credits,
      contacts: found,
    });
    await ctx.scheduler.runAfter(0, internal.prospecting.step, { runId });
  },
});

// Ownership of new rows: PROSPECTING_OWNER_EMAIL, else ADMIN_EMAIL, else
// left unassigned (the whole team sees it).
async function ownerOf(ctx: MutationCtx): Promise<Id<"users"> | undefined> {
  const address = (env.PROSPECTING_OWNER_EMAIL ?? env.ADMIN_EMAIL ?? "").trim().toLowerCase();
  if (!address) return undefined;
  const user = await ctx.db.query("users").withIndex("email", (q) => q.eq("email", address)).first();
  return user?._id;
}

const ANGLE: Record<string, string> = {
  GB: "CHAPS / cross-border ISO 20022",
  AU: "HVCS / NPP ISO 20022",
  CH: "SIC / cross-border ISO 20022",
  DE: "SEPA + cross-border ISO 20022",
  ES: "SEPA + cross-border ISO 20022",
};

const contactArg = v.object({ name: v.string(), title: v.string(), email: v.string(), linkedin: v.string() });

export const saveBank = internalMutation({
  args: {
    runId: v.optional(v.id("prospectingRuns")),
    targetId: v.id("prospectTargets"),
    linkedinUrl: v.optional(v.string()),
    people: v.number(),
    credits: v.number(),
    contacts: v.array(contactArg),
  },
  handler: async (ctx, args) => saveBankHelper(ctx, args),
});

async function saveBankHelper(
  ctx: MutationCtx,
  args: {
    runId?: Id<"prospectingRuns">;
    targetId: Id<"prospectTargets">;
    linkedinUrl?: string;
    people: number;
    credits: number;
    contacts: Found[];
  },
) {
  {
    const target = await ctx.db.get("prospectTargets", args.targetId);
    if (!target) return 0;
    let added = 0;
    // Nobody twice: skip anyone already in outreach, under any company.
    const contacts: Found[] = [];
    for (const c of args.contacts) {
      const known = await ctx.db.query("prospectContacts").withIndex("by_email", (q) => q.eq("email", c.email)).first();
      if (!known) contacts.push(c);
    }
    if (contacts.length > 0) {
      const ownerId = await ownerOf(ctx);
      const now = Date.now();
      let prospect = await ctx.db
        .query("prospects")
        .withIndex("by_nameKey", (q) => q.eq("nameKey", target.nameKey))
        .first();
      if (!prospect) {
        const angle = ANGLE[target.country] ?? "ISO 20022 migration";
        const germany = target.country === "DE" ? " Germany: cold email needs prior consent (UWG), so connect on LinkedIn first." : "";
        const prospectId = await ctx.db.insert("prospects", {
          name: target.name,
          nameKey: target.nameKey,
          industry: "Banking",
          location: target.countryName,
          website: target.domain ? `https://${target.domain}` : undefined,
          source: SOURCE,
          notes: `Payments lead (Netlink Testlabs): ${angle} – Swift testing, Swift Alliance Cloud, ISO 20022 Translator.${germany}`,
          priority: "normal",
          stage: "to_contact",
          ownerId,
          createdAt: now,
          updatedAt: now,
        });
        await ctx.db.insert("prospectActivity", {
          prospectId,
          kind: "change",
          toStage: "to_contact",
          text: "Added by the weekly payments search",
          createdAt: now,
        });
        prospect = await ctx.db.get("prospects", prospectId);
      }
      if (prospect) {
        const existing = await ctx.db
          .query("prospectContacts")
          .withIndex("by_prospectId", (q) => q.eq("prospectId", prospect!._id))
          .take(200);
        for (const c of contacts) {
          const same = existing.some((x) => x.email === c.email || x.name.toLowerCase() === c.name.toLowerCase());
          if (same || existing.length + added >= 200) continue;
          await ctx.db.insert("prospectContacts", {
            prospectId: prospect._id,
            name: c.name,
            title: c.title || undefined,
            email: c.email,
            linkedin: c.linkedin,
            isPrimary: existing.length + added === 0,
            lookupStatus: "current",
            lookupTitle: c.title || undefined,
            lookupLevel: "decision_maker",
            lookupSource: "BlitzAPI via Firecrawl",
            lookedUpAt: now,
            createdAt: now,
          });
          added++;
        }
        if (added > 0) {
          await ctx.db.insert("prospectActivity", {
            prospectId: prospect._id,
            kind: "note",
            text: `Weekly payments search added ${added} contact${added === 1 ? "" : "s"} with a confirmed work email.`,
            createdAt: now,
          });
        }
      }
    }
    await ctx.db.patch("prospectTargets", target._id, {
      status: "done",
      linkedinUrl: args.linkedinUrl ?? target.linkedinUrl,
      peopleFound: args.people,
      contactsAdded: added,
      checkedAt: Date.now(),
    });
    if (args.runId) {
      const run = await ctx.db.get("prospectingRuns", args.runId);
      if (run) {
        await ctx.db.patch("prospectingRuns", run._id, {
          banksChecked: run.banksChecked + 1,
          peopleFound: run.peopleFound + args.people,
          contactsAdded: run.contactsAdded + added,
          creditsUsed: run.creditsUsed + args.credits,
        });
      }
    }
    return added;
  }
}

// One-off: banks searched by hand before this job existed, with the
// contacts found then. They're marked done so they're never paid for again.
export const seedDone = internalMutation({
  args: {
    banks: v.array(
      v.object({
        name: v.string(),
        country: v.string(),
        countryName: v.string(),
        domain: v.optional(v.string()),
        linkedinUrl: v.optional(v.string()),
        people: v.number(),
        contacts: v.array(contactArg),
      }),
    ),
  },
  handler: async (ctx, { banks }) => {
    let contacts = 0;
    for (const b of banks) {
      const nameKey = nameKeyOf(b.name);
      let target = await ctx.db.query("prospectTargets").withIndex("by_nameKey", (q) => q.eq("nameKey", nameKey)).first();
      if (!target) {
        const id = await ctx.db.insert("prospectTargets", {
          name: b.name.trim(),
          nameKey,
          country: b.country,
          countryName: b.countryName,
          domain: b.domain?.replace(/^www\./, ""),
          linkedinUrl: cleanLinkedin(b.linkedinUrl),
          status: "waiting",
          createdAt: Date.now(),
        });
        target = await ctx.db.get("prospectTargets", id);
      }
      if (!target || target.status === "done") continue;
      contacts += await saveBankHelper(ctx, {
        targetId: target._id,
        linkedinUrl: target.linkedinUrl,
        people: b.people,
        credits: 0,
        contacts: b.contacts,
      });
    }
    return contacts;
  },
});

export const addToRun = internalMutation({
  args: {
    runId: v.id("prospectingRuns"),
    creditsUsed: v.optional(v.number()),
    banksFoundNew: v.optional(v.number()),
    countries: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const run = await ctx.db.get("prospectingRuns", args.runId);
    if (!run) return;
    await ctx.db.patch("prospectingRuns", run._id, {
      creditsUsed: run.creditsUsed + (args.creditsUsed ?? 0),
      banksFoundNew: run.banksFoundNew + (args.banksFoundNew ?? 0),
      countries: [...run.countries, ...(args.countries ?? [])],
    });
  },
});

export const noteRun = internalMutation({
  args: { runId: v.id("prospectingRuns"), note: v.string() },
  handler: async (ctx, { runId, note }) => {
    const run = await ctx.db.get("prospectingRuns", runId);
    if (run) await ctx.db.patch("prospectingRuns", runId, { note: [run.note, note].filter(Boolean).join(" | ").slice(0, 1000) });
  },
});

// ---------- Weekly summary ----------

export const finish = internalMutation({
  args: { runId: v.id("prospectingRuns") },
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get("prospectingRuns", runId);
    if (!run) return;
    const ownerId = await ownerOf(ctx);
    if (!ownerId) return;
    const names = run.countries.map((c) => COUNTRIES[c] ?? c).join(", ") || "banks already on the list";
    const summary =
      `Checked ${run.banksChecked} bank${run.banksChecked === 1 ? "" : "s"} (${names}), added ` +
      `${run.contactsAdded} decision-maker${run.contactsAdded === 1 ? "" : "s"} with a confirmed work email. ` +
      `About ${run.creditsUsed} Firecrawl credits used.`;
    await ctx.db.insert("notifications", {
      userId: ownerId,
      title: "Weekly payments search done",
      body: summary,
      link: "/recruiter/outreach",
      createdAt: Date.now(),
      read: false,
    });
    const user: Doc<"users"> | null = await ctx.db.get("users", ownerId);
    if (user?.email) {
      await queueEmail(ctx, {
        to: user.email,
        subject: `Payments search: ${run.contactsAdded} new contact${run.contactsAdded === 1 ? "" : "s"} in outreach`,
        kind: "prospecting_weekly",
        html: layout({
          heading: "This week's payments search",
          paragraphs: [
            escapeHtml(summary),
            "They're in outreach as “To contact”, with source “Payments prospecting (weekly)”. Nothing has been sent to anyone.",
            ...(run.note ? [`Problems: ${escapeHtml(run.note)}`] : []),
          ],
          button: { label: "Open outreach", url: `${siteUrl()}/recruiter/outreach` },
        }),
      });
    }
  },
});

// ---------- For the page: last runs ----------

export const recentRuns = query({
  args: {},
  handler: async (ctx) => {
    await requireRecruiter(ctx);
    const runs = await ctx.db.query("prospectingRuns").withIndex("by_startedAt").order("desc").take(8);
    const waiting = await ctx.db
      .query("prospectTargets")
      .withIndex("by_status_and_createdAt", (q) => q.eq("status", "waiting"))
      .take(500);
    return {
      on: !!env.FIRECRAWL_API_KEY && env.PROSPECTING_PAUSED !== "1",
      waiting: waiting.length,
      runs: runs.map((r) => ({
        startedAt: r.startedAt,
        banksChecked: r.banksChecked,
        contactsAdded: r.contactsAdded,
        creditsUsed: r.creditsUsed,
        countries: r.countries.map((c) => COUNTRIES[c] ?? c),
        note: r.note,
      })),
    };
  },
});

// Start a run now, from the command line (npx convex run
// prospecting:runNow), ignoring the once-a-week guard.
export const runNow = internalMutation({
  args: { banks: v.optional(v.number()) }, // e.g. {"banks": 1} for a small test
  handler: async (ctx, { banks }) => {
    if (!env.FIRECRAWL_API_KEY) throw new ConvexError("FIRECRAWL_API_KEY isn't set.");
    const runId = await ctx.db.insert("prospectingRuns", {
      startedAt: Date.now(),
      banksChecked: 0,
      banksFoundNew: 0,
      peopleFound: 0,
      contactsAdded: 0,
      creditsUsed: 0,
      countries: [],
      bankLimit: banks,
    });
    await ctx.scheduler.runAfter(0, internal.prospecting.refill, { runId, banks });
    return runId;
  },
});
