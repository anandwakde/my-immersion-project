import { useMutation, useQuery } from "convex/react";
import { useMemo, useState, type ReactNode } from "react";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Link } from "@/lib/Link";
import { navigate, useSearchParam } from "@/lib/router";
import { errorMessage } from "@/lib/errors";
import { parseText, readTables, tablesFromHtml } from "@/lib/tableFiles";

// New-business outreach: companies we approach about their hiring needs.
// Shared by the whole team; changes show up on everyone's screen at once.
//   /recruiter/outreach[?view=board|list|today&owner=…]   Board / list / today
//   /recruiter/outreach/templates                         Email templates
//   /recruiter/outreach/import                            Import a spreadsheet
//   /recruiter/outreach/:prospectId                       One company

const STAGE_LABEL = {
  to_contact: "To contact",
  contacted: "Contacted",
  replied: "Replied",
  meeting: "Meeting booked",
  proposal: "Terms sent",
  won: "Won",
  lost: "Lost",
  not_now: "Not now",
} as const;
type Stage = keyof typeof STAGE_LABEL;
const STAGES = Object.keys(STAGE_LABEL) as Stage[];
const FINISHED: Stage[] = ["won", "lost"];

const STAGE_TONE: Record<Stage, string> = {
  to_contact: "bg-sky-100 text-sky-900",
  contacted: "bg-indigo-100 text-indigo-900",
  replied: "bg-violet-100 text-violet-900",
  meeting: "bg-amber-100 text-amber-900",
  proposal: "bg-orange-100 text-orange-900",
  won: "bg-emerald-100 text-emerald-900",
  lost: "bg-zinc-100 text-zinc-600",
  not_now: "bg-zinc-200 text-zinc-800",
};

const TOUCH_LABEL = { email: "Email", call: "Call", linkedin: "LinkedIn message", meeting: "Meeting", other: "Other" } as const;
type TouchKind = keyof typeof TOUCH_LABEL;

const selectClass = "h-9 rounded-md border border-input bg-background px-2 text-sm";
const textareaClass = "min-h-[4rem] w-full rounded-md border border-input bg-background px-3 py-2 text-sm";

function localToday() {
  return new Date().toLocaleDateString("en-CA");
}
function addDays(date: string, days: number) {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}
function weekStart(today: string) {
  const day = new Date(`${today}T12:00:00`).getDay(); // 0 = Sunday
  return addDays(today, -((day + 6) % 7)); // back to Monday
}
function prettyDate(s: string) {
  return new Date(`${s}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
function timeAgo(at: number) {
  const mins = Math.round((Date.now() - at) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function useSaver() {
  const [error, setError] = useState<string | null>(null);
  async function save(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(errorMessage(err, "Couldn't save — please try again."));
      return false;
    }
  }
  const banner = error ? (
    <p role="alert" className="mt-3 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900">
      {error}
    </p>
  ) : null;
  return { save, banner };
}

function Card({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="rounded-lg border border-border bg-card p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold text-foreground">{title}</h2>
        {action}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
      {label}
      {children}
    </label>
  );
}

function StageBadge({ stage }: { stage: Stage }) {
  return <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${STAGE_TONE[stage]}`}>{STAGE_LABEL[stage]}</span>;
}

function SubNav({ active }: { active: "home" | "templates" | "import" }) {
  const items = [
    { key: "home", href: "/recruiter/outreach", label: "Companies" },
    { key: "import", href: "/recruiter/outreach/import", label: "Import a list" },
  ] as const;
  return (
    <div className="mt-4 flex flex-wrap gap-4 text-sm">
      {items.map((i) => (
        <Link
          key={i.key}
          href={i.href}
          className={active === i.key ? "font-semibold text-foreground underline underline-offset-4" : "text-muted-foreground hover:text-foreground"}
        >
          {i.label}
        </Link>
      ))}
    </div>
  );
}

// ===================== Simple list (the Outreach home) =====================

// Plain-language status names for the simple list.
const SIMPLE_LABEL: Record<Stage, string> = {
  to_contact: "Not contacted",
  contacted: "Contacted",
  replied: "Replied",
  meeting: "Meeting",
  proposal: "Terms sent",
  won: "Won",
  lost: "Not interested",
  not_now: "Not now",
};

type SimpleRow = NonNullable<ReturnType<typeof useSimpleList>>[number];
function useSimpleList() {
  return useQuery(api.outreach.simpleList);
}

const FILTERS = [
  { key: "all", label: "All" },
  { key: "not", label: "Not contacted" },
  { key: "due", label: "Follow-up due" },
  { key: "dm", label: "Has decision-maker" },
  { key: "contacted", label: "Contacted" },
  { key: "replied", label: "Replied" },
  { key: "won", label: "Won" },
  { key: "closed", label: "Not interested / not now" },
] as const;
type FilterKey = (typeof FILTERS)[number]["key"];

type SimpleEmail = SimpleRow["emails"][number];
const isDecisionMaker = (e: SimpleEmail) => e.lookupStatus === "current" && e.lookupLevel === "decision_maker";

const LOOKUP_BADGE: Record<string, [string, string]> = {
  queued: ["Checking…", "bg-zinc-100 text-zinc-600"],
  running: ["Checking…", "bg-zinc-100 text-zinc-600"],
  current: ["Still there", "bg-emerald-100 text-emerald-900"],
  left: ["May have left", "bg-amber-100 text-amber-900"],
  not_found: ["Not found online", "bg-zinc-100 text-zinc-700"],
  skipped: ["Shared inbox", "bg-zinc-100 text-zinc-600"],
  error: ["Check failed", "bg-red-100 text-red-900"],
};

// "Check contacts": searches the web for each person and marks the result.
function CheckContactsButton({ save }: { save: Save }) {
  const progress = useQuery(api.contactLookup.progress);
  const start = useMutation(api.contactLookup.start);
  const [note, setNote] = useState<string | null>(null);
  const waiting = progress?.waiting ?? 0;
  return (
    <div className="flex items-center gap-2">
      {waiting > 0 ? (
        <span className="text-sm text-muted-foreground">Checking contacts… {waiting} left</span>
      ) : (
        note && <span className="text-sm text-muted-foreground">{note}</span>
      )}
      <Button
        variant="outline"
        disabled={waiting > 0}
        title="Searches Google for each person and marks whether they're still there, their job title, and if they're a decision-maker"
        onClick={() =>
          void save(async () => {
            const r = await start({});
            setNote(r.queued === 0 ? "Everyone's already checked." : null);
          })
        }
      >
        Check contacts
      </Button>
    </div>
  );
}

function isDue(r: SimpleRow, today: string) {
  return !FINISHED.includes(r.stage) && r.stage !== "not_now" && r.followUpDate !== null && r.followUpDate <= today;
}
function inFilter(r: SimpleRow, f: FilterKey, today: string) {
  switch (f) {
    case "all":
      return true;
    case "not":
      return r.stage === "to_contact";
    case "due":
      return isDue(r, today);
    case "dm":
      return r.emails.some(isDecisionMaker);
    case "contacted":
      return r.stage === "contacted";
    case "replied":
      return r.stage === "replied" || r.stage === "meeting" || r.stage === "proposal";
    case "won":
      return r.stage === "won";
    case "closed":
      return r.stage === "lost" || r.stage === "not_now";
  }
}

export function OutreachSimple() {
  const rows = useSimpleList();
  const showParam = useSearchParam("show");
  const filter: FilterKey = FILTERS.some((f) => f.key === showParam) ? (showParam as FilterKey) : "all";
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [today] = useState(localToday);
  const { save, banner } = useSaver();

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (rows ?? []).filter(
      (r) => inFilter(r, filter, today) && (!q || `${r.name} ${r.notes} ${r.emails.map((e) => e.email).join(" ")}`.toLowerCase().includes(q)),
    );
  }, [rows, filter, search, today]);

  if (rows === undefined) return <p className="mt-6 text-sm text-muted-foreground">Loading...</p>;
  if (rows === null) return <p className="mt-6 text-sm text-muted-foreground">Sign in to see outreach.</p>;

  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-3xl font-extrabold tracking-tight text-foreground">New business outreach</h1>
          <p className="mt-1 text-sm text-muted-foreground">Who we&rsquo;ve contacted, and who to follow up with.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <CheckContactsButton save={save} />
          <Link href="/recruiter/outreach/import" className="inline-flex h-9 items-center rounded-md border border-border px-3 text-sm font-medium hover:bg-muted">
            Import a list
          </Link>
          <Button onClick={() => setAdding(true)}>+ Add company</Button>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => {
          const count = rows.filter((r) => inFilter(r, f.key, today)).length;
          const active = filter === f.key;
          const alert = f.key === "due" && count > 0 && !active;
          return (
            <button
              key={f.key}
              onClick={() => setParam("show", f.key === "all" ? null : f.key)}
              className={`rounded-full border px-3 py-1 text-sm font-medium ${
                active
                  ? "border-primary bg-primary text-primary-foreground"
                  : alert
                    ? "border-red-300 bg-red-50 text-red-900 hover:border-red-500"
                    : "border-border bg-background text-foreground hover:border-primary"
              }`}
            >
              {f.label} <span className="opacity-70">{count}</span>
            </button>
          );
        })}
        <Input className="ml-auto h-9 w-56" placeholder="Search company or email" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      {banner}

      {rows.length === 0 ? (
        <p className="mt-6 rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          No companies yet. <Link href="/recruiter/outreach/import" className="font-medium text-primary hover:underline">Import your list</Link> or add one.
        </p>
      ) : (
        <div className="mt-3 overflow-x-auto rounded-lg border border-border bg-card shadow-sm">
          <table className="w-full text-left text-sm">
            <thead className="bg-muted text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Company</th>
                <th className="px-3 py-2">Emails</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Contacted on</th>
                <th className="px-3 py-2">Follow up on</th>
                <th className="px-3 py-2">Notes</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => (
                <SimpleListRow key={r.prospectId} r={r} today={today} save={save} />
              ))}
            </tbody>
          </table>
          {visible.length === 0 && <p className="p-4 text-sm text-muted-foreground">Nothing here.</p>}
        </div>
      )}
      <AddCompanyDialog open={adding} onOpenChange={setAdding} />
    </div>
  );
}

// Decision-makers who are still there first, people who left last.
function sortEmails(emails: SimpleEmail[]) {
  const rank = (e: SimpleEmail) => (isDecisionMaker(e) ? 0 : e.lookupStatus === "current" ? 1 : e.lookupStatus === "left" ? 3 : 2);
  return [...emails].sort((a, b) => rank(a) - rank(b));
}

function EmailSummary({ emails }: { emails: SimpleEmail[] }) {
  const dm = emails.filter(isDecisionMaker).length;
  const left = emails.filter((e) => e.lookupStatus === "left").length;
  if (dm === 0 && left === 0) return null;
  return (
    <p className="mt-0.5 whitespace-nowrap text-xs">
      {dm > 0 && <span className="font-semibold text-violet-800">★ {dm} decision-maker{dm === 1 ? "" : "s"}</span>}
      {dm > 0 && left > 0 && " · "}
      {left > 0 && <span className="text-amber-800">{left} may have left</span>}
    </p>
  );
}

function SimpleListRow({ r, today, save }: { r: SimpleRow; today: string; save: Save }) {
  const update = useMutation(api.outreach.update);
  const setContactedOn = useMutation(api.outreach.setContactedOn);
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState(r.notes);
  const [copiedAll, setCopiedAll] = useState(false);
  const due = isDue(r, today);
  const dateClass = "h-8 rounded-md border border-input bg-background px-2 text-sm";

  return (
    <>
      <tr className="border-t border-border align-top">
        <td className="px-3 py-2">
          <Link href={`/recruiter/outreach/${r.prospectId}`} className="font-semibold text-foreground hover:underline">
            {r.name}
          </Link>
        </td>
        <td className="px-3 py-2">
          {r.emails.length === 0 ? (
            <span className="text-muted-foreground">—</span>
          ) : (
            <button type="button" onClick={() => setOpen(!open)} className="whitespace-nowrap font-medium text-primary hover:underline">
              {r.emails.length} email{r.emails.length === 1 ? "" : "s"} {open ? "▴" : "▾"}
            </button>
          )}
          <EmailSummary emails={r.emails} />
        </td>
        <td className="px-3 py-2">
          <select
            className={`h-8 rounded-md border border-input px-2 text-sm font-medium ${STAGE_TONE[r.stage]}`}
            value={r.stage}
            onChange={(e) => {
              const stage = e.target.value as Stage;
              void save(async () => {
                await update({ prospectId: r.prospectId, stage });
                // Marking it Contacted without a date means "today".
                if (stage === "contacted" && !r.contactedOn) await setContactedOn({ prospectId: r.prospectId, date: today });
              });
            }}
          >
            {STAGES.map((s) => (
              <option key={s} value={s}>
                {SIMPLE_LABEL[s]}
              </option>
            ))}
          </select>
        </td>
        <td className="px-3 py-2">
          <input
            type="date"
            className={dateClass}
            max={today}
            value={r.contactedOn ?? ""}
            onChange={(e) => void save(() => setContactedOn({ prospectId: r.prospectId, date: e.target.value || null }))}
          />
        </td>
        <td className="px-3 py-2">
          <input
            type="date"
            className={`${dateClass} ${due ? "border-red-400 bg-red-50 text-red-900" : ""}`}
            value={r.followUpDate ?? ""}
            onChange={(e) => void save(() => update({ prospectId: r.prospectId, followUpDate: e.target.value || null }))}
          />
          {due && <p className="mt-0.5 text-xs font-medium text-red-700">Due</p>}
        </td>
        <td className="min-w-[14rem] px-3 py-2">
          <input
            className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm"
            placeholder="Add a note"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            onBlur={() => {
              if (notes.trim() !== r.notes) void save(() => update({ prospectId: r.prospectId, notes: notes.trim() }));
            }}
          />
        </td>
      </tr>
      {open && (
        <tr className="bg-muted/40">
          <td />
          <td colSpan={5} className="px-3 pb-3 pt-1">
            <ul className="flex flex-col gap-1">
              {sortEmails(r.emails).map((e) => (
                <li key={e.email} className="flex flex-col gap-0.5 border-b border-border/60 py-1.5 last:border-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="select-all font-medium">{e.email}</span>
                    <CopyEmail email={e.email} />
                    {e.lookupStatus && (
                      <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${LOOKUP_BADGE[e.lookupStatus][1]}`}>
                        {LOOKUP_BADGE[e.lookupStatus][0]}
                      </span>
                    )}
                    {isDecisionMaker(e) && <span className="rounded bg-violet-100 px-1.5 py-0.5 text-xs font-semibold text-violet-900">★ Decision-maker</span>}
                    {e.title && <span className="text-xs text-foreground">{e.title}</span>}
                  </div>
                  {e.lookupSummary && e.lookupStatus !== "skipped" && (
                    <p className="text-xs text-muted-foreground">
                      {e.lookupSummary}{" "}
                      {e.lookupSource && (
                        <a href={e.lookupSource} target="_blank" rel="noreferrer noopener" className="underline">
                          source
                        </a>
                      )}
                    </p>
                  )}
                </li>
              ))}
            </ul>
            {r.emails.length > 1 && (
              <button
                type="button"
                className="mt-2 rounded border border-border px-2 py-0.5 text-xs font-medium hover:bg-muted"
                onClick={() =>
                  void navigator.clipboard.writeText(r.emails.map((e) => e.email).join("; ")).then(() => {
                    setCopiedAll(true);
                    setTimeout(() => setCopiedAll(false), 1500);
                  })
                }
              >
                {copiedAll ? "Copied ✓" : `Copy all ${r.emails.length} emails`}
              </button>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

// ===================== Board / list / today =====================

type View = "board" | "list" | "today";
const VIEW_LABEL: Record<View, string> = { today: "Today", board: "Board", list: "List" };

function setParam(name: string, value: string | null) {
  const params = new URLSearchParams(window.location.search);
  if (value) params.set(name, value);
  else params.delete(name);
  const qs = params.toString();
  navigate(`/recruiter/outreach${qs ? `?${qs}` : ""}`);
}

type Row = NonNullable<ReturnType<typeof useBoard>>["rows"][number];
function useBoard() {
  const [today] = useState(localToday);
  return useQuery(api.outreach.board, { today, weekStart: weekStart(today) });
}

export function OutreachHome() {
  const viewParam = useSearchParam("view");
  const view: View = viewParam === "list" || viewParam === "today" ? viewParam : "board";
  const ownerParam = useSearchParam("owner");
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [today] = useState(localToday);

  const data = useBoard();
  const people = useQuery(api.tracker.listRecruiters);
  const update = useMutation(api.outreach.update);
  const { save, banner } = useSaver();

  const ownerFilter = people?.find((p) => p._id === ownerParam)?._id ?? "";
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.rows ?? []).filter((r) => {
      if (ownerFilter && r.ownerId !== ownerFilter) return false;
      if (q && !`${r.name} ${r.contactName ?? ""} ${r.industry ?? ""} ${r.location ?? ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [data, ownerFilter, search]);

  const todayRows = useMemo(
    () =>
      filtered
        .filter((r) => !FINISHED.includes(r.stage) && r.followUpDate !== null && r.followUpDate <= today)
        .sort((a, b) => (a.followUpDate ?? "").localeCompare(b.followUpDate ?? "")),
    [filtered, today],
  );
  const attentionCount = filtered.filter((r) => r.attention.length > 0).length;

  if (data === undefined) return <p className="mt-6 text-sm text-muted-foreground">Loading...</p>;
  if (data === null) return <p className="mt-6 text-sm text-muted-foreground">Sign in to see outreach.</p>;

  const pipeline = (stages: Stage[]) => filtered.filter((r) => stages.includes(r.stage)).length;

  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-3xl font-extrabold tracking-tight text-foreground">New business outreach</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Companies we&rsquo;re approaching about their hiring needs. Shared with the whole team.
          </p>
        </div>
        <Button onClick={() => setAdding(true)}>+ Add company</Button>
      </div>
      <SubNav active="home" />

      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Companies contacted this week" value={data.week.companiesTouched} />
        <Stat label="Emails, calls & messages this week" value={data.week.touches} />
        <Stat label="Replies this week" value={data.week.replies} />
        <Stat label="Meetings booked this week" value={data.week.meetings} />
        <Stat label="Won this week" value={data.week.won} tone="good" />
        <Stat label="In conversation now" value={pipeline(["replied", "meeting", "proposal"])} />
      </div>

      <div className="mt-4 flex flex-wrap items-end gap-3 rounded-lg border border-border bg-card p-4 shadow-sm">
        <div className="flex gap-2" role="tablist" aria-label="View">
          {(["today", "board", "list"] as View[]).map((v) => (
            <button
              key={v}
              role="tab"
              aria-selected={view === v}
              onClick={() => setParam("view", v === "board" ? null : v)}
              className={`rounded-full border px-3 py-1 text-sm font-medium ${
                view === v
                  ? "border-primary bg-primary text-primary-foreground"
                  : v === "today" && todayRows.length > 0
                    ? "border-red-300 bg-red-50 text-red-900 hover:border-red-500"
                    : "border-border bg-card text-muted-foreground hover:text-foreground"
              }`}
            >
              {VIEW_LABEL[v]}
              {v === "today" ? <span className="tabular-nums"> ({todayRows.length})</span> : null}
            </button>
          ))}
        </div>
        <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-sm">
          <span className="font-medium">Search</span>
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Company, contact, industry, city" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Owner</span>
          <select className={selectClass} value={ownerFilter} onChange={(e) => setParam("owner", e.target.value || null)}>
            <option value="">Everyone</option>
            {people?.map((p) => (
              <option key={p._id} value={p._id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {attentionCount > 0 && view !== "today" && (
        <p className="mt-3 text-sm text-red-900">
          {attentionCount} compan{attentionCount === 1 ? "y needs" : "ies need"} attention — they&rsquo;re outlined in red.
        </p>
      )}
      {data.truncated && (
        <p className="mt-3 text-sm text-amber-900">Showing the newest 2,000 companies only.</p>
      )}
      {banner}

      {data.rows.length === 0 ? (
        <div className="mt-8 rounded-xl border border-dashed border-border py-12 text-center">
          <p className="text-lg font-semibold text-foreground">No companies yet</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Add your first company, or{" "}
            <Link href="/recruiter/outreach/import" className="font-medium text-primary hover:underline">
              import a list from Excel
            </Link>
            .
          </p>
        </div>
      ) : view === "board" ? (
        <BoardView rows={filtered} onMove={(id, stage) => void save(() => update({ prospectId: id, stage }))} />
      ) : view === "list" ? (
        <ListView rows={filtered} />
      ) : (
        <TodayView rows={todayRows} today={today} />
      )}

      <AddCompanyDialog open={adding} onOpenChange={setAdding} />
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "good" }) {
  return (
    <div className={`rounded-lg border p-3 shadow-sm ${tone === "good" && value > 0 ? "border-emerald-300 bg-emerald-50" : "border-border bg-card"}`}>
      <p className="text-2xl font-extrabold tabular-nums text-foreground">{value}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

function CompanyCard({ r, compact }: { r: Row; compact?: boolean }) {
  return (
    <div className={`rounded-lg border bg-card p-3 shadow-sm ${r.attention.length > 0 ? "border-red-300" : "border-border"}`}>
      <div className="flex items-start justify-between gap-2">
        <Link href={`/recruiter/outreach/${r.prospectId}`} className="font-bold text-foreground hover:underline">
          {r.name}
        </Link>
        {r.priority === "high" && <span className="shrink-0 rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-bold text-white">HIGH</span>}
      </div>
      {r.contactName && <p className="text-xs text-muted-foreground">{r.contactName}</p>}
      {!compact && (r.industry || r.location) && (
        <p className="text-xs text-muted-foreground">{[r.industry, r.location].filter(Boolean).join(" · ")}</p>
      )}
      <p className="mt-1 text-xs text-muted-foreground">
        {r.ownerName ?? "No owner"}
        {r.followUpDate ? ` · follow up ${prettyDate(r.followUpDate)}` : ""}
      </p>
      {r.attention.length > 0 && (
        <ul className="mt-1.5 flex flex-wrap gap-1">
          {r.attention.map((a) => (
            <li key={a} className="rounded bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-900">
              {a}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Columns by stage. Cards can be dragged between columns.
function BoardView({ rows, onMove }: { rows: Row[]; onMove: (id: Id<"prospects">, stage: Stage) => void }) {
  const [dragOver, setDragOver] = useState<Stage | null>(null);
  return (
    <div className="mt-6 -mx-6 overflow-x-auto px-6 pb-4">
      <p className="mb-2 text-xs text-muted-foreground">Drag a card to another column to change its stage.</p>
      <div className="flex gap-3" style={{ minWidth: `${STAGES.length * 15}rem` }}>
        {STAGES.map((stage) => {
          const list = rows
            .filter((r) => r.stage === stage)
            .sort(
              (a, b) =>
                Number(b.attention.length > 0) - Number(a.attention.length > 0) ||
                Number(b.priority === "high") - Number(a.priority === "high") ||
                (a.followUpDate ?? "9999").localeCompare(b.followUpDate ?? "9999"),
            );
          return (
            <section
              key={stage}
              aria-label={STAGE_LABEL[stage]}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(stage);
              }}
              onDragLeave={() => setDragOver((s) => (s === stage ? null : s))}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(null);
                const id = e.dataTransfer.getData("text/prospect");
                const from = e.dataTransfer.getData("text/stage");
                if (id && from !== stage) onMove(id as Id<"prospects">, stage);
              }}
              className={`flex w-60 shrink-0 flex-col gap-2 rounded-lg p-2 ${dragOver === stage ? "bg-primary/10 ring-2 ring-primary" : "bg-muted/50"}`}
            >
              <h2 className="flex items-center justify-between px-1 text-sm font-bold text-foreground">
                {STAGE_LABEL[stage]}
                <span className="font-normal tabular-nums text-muted-foreground">{list.length}</span>
              </h2>
              {list.map((r) => (
                <div
                  key={r.prospectId}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData("text/prospect", r.prospectId);
                    e.dataTransfer.setData("text/stage", r.stage);
                  }}
                  className="cursor-grab active:cursor-grabbing"
                >
                  <CompanyCard r={r} compact />
                </div>
              ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function ListView({ rows }: { rows: Row[] }) {
  const sorted = [...rows].sort(
    (a, b) =>
      Number(b.attention.length > 0) - Number(a.attention.length > 0) ||
      Number(FINISHED.includes(a.stage)) - Number(FINISHED.includes(b.stage)) ||
      (a.followUpDate ?? "9999").localeCompare(b.followUpDate ?? "9999") ||
      a.name.localeCompare(b.name),
  );
  if (sorted.length === 0) return <p className="mt-8 text-center text-sm text-muted-foreground">No companies match.</p>;
  return (
    <ul className="mt-6 flex flex-col gap-2">
      {sorted.map((r) => (
        <li key={r.prospectId}>
          <div className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-3 shadow-sm ${r.attention.length > 0 ? "border-red-300" : "border-border"}`}>
            <div className="min-w-0">
              <Link href={`/recruiter/outreach/${r.prospectId}`} className="font-bold text-foreground hover:underline">
                {r.name}
              </Link>
              {r.priority === "high" && <span className="ml-2 rounded bg-red-600 px-1.5 py-0.5 text-xs font-bold text-white">High priority</span>}
              <p className="text-sm text-muted-foreground">
                {[r.contactName, r.industry, r.location].filter(Boolean).join(" · ") || "No details yet"}
              </p>
              <p className="text-xs text-muted-foreground">
                {r.ownerName ?? "No owner"}
                {r.followUpDate ? ` · follow up ${prettyDate(r.followUpDate)}` : ""}
                {r.lastTouchedAt ? ` · last contacted ${timeAgo(r.lastTouchedAt)}` : " · not contacted yet"}
              </p>
              {r.attention.length > 0 && (
                <ul className="mt-1 flex flex-wrap gap-1">
                  {r.attention.map((a) => (
                    <li key={a} className="rounded bg-red-50 px-2 py-0.5 text-xs font-medium text-red-900">
                      {a}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <StageBadge stage={r.stage} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function TodayView({ rows, today }: { rows: Row[]; today: string }) {
  if (rows.length === 0) {
    return <p className="mt-8 text-center text-sm text-muted-foreground">Nothing to follow up today. 🎉</p>;
  }
  return (
    <div className="mt-6">
      <p className="mb-3 text-sm text-muted-foreground">
        Follow-ups due today or overdue. Open a company to log what you did and set the next date.
      </p>
      <ul className="flex flex-col gap-2">
        {rows.map((r) => (
          <li key={r.prospectId}>
            <Link
              href={`/recruiter/outreach/${r.prospectId}`}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3 shadow-sm hover:border-primary/40"
            >
              <span className="min-w-0">
                <span className="font-bold text-foreground">{r.name}</span>
                <span className="block text-sm text-muted-foreground">
                  {r.contactName ?? "No contact yet"} · {r.ownerName ?? "No owner"}
                </span>
              </span>
              <span className="flex items-center gap-2">
                <span className={`text-sm font-semibold ${r.followUpDate! < today ? "text-red-700" : "text-foreground"}`}>
                  {r.followUpDate === today ? "Due today" : `Overdue since ${prettyDate(r.followUpDate!)}`}
                </span>
                <StageBadge stage={r.stage} />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function AddCompanyDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const create = useMutation(api.outreach.create);
  const people = useQuery(api.tracker.listRecruiters);
  const { save, banner } = useSaver();
  const empty = { name: "", industry: "", location: "", website: "", source: "", hiringNeeds: "", cName: "", cTitle: "", cEmail: "", cPhone: "", cLinkedin: "", ownerId: "", priority: "normal" };
  const [f, setF] = useState(empty);
  const [existed, setExisted] = useState<Id<"prospects"> | null>(null);
  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const me = people?.find((p) => p.isMe)?._id ?? "";

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          setF(empty);
          setExisted(null);
        }
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Add a company</DialogTitle>
          <DialogDescription>Only the company name is required — you can fill in the rest later.</DialogDescription>
        </DialogHeader>
        <form
          id="add-company"
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save(async () => {
              const res = await create({
                name: f.name,
                industry: f.industry,
                location: f.location,
                website: f.website,
                source: f.source,
                hiringNeeds: f.hiringNeeds,
                priority: f.priority as "high" | "normal",
                ownerId: (f.ownerId || me || undefined) as Id<"users"> | undefined,
                contact: f.cName.trim()
                  ? { name: f.cName, title: f.cTitle, email: f.cEmail, phone: f.cPhone, linkedin: f.cLinkedin }
                  : undefined,
              });
              if (res.existed) setExisted(res.prospectId);
              else {
                onOpenChange(false);
                setF(empty);
                navigate(`/recruiter/outreach/${res.prospectId}`);
              }
            });
          }}
        >
          <Field label="Company name *">
            <Input required value={f.name} onChange={set("name")} autoFocus />
          </Field>
          {existed && (
            <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              This company is already in outreach.{" "}
              <button
                type="button"
                className="font-semibold underline"
                onClick={() => {
                  onOpenChange(false);
                  navigate(`/recruiter/outreach/${existed}`);
                }}
              >
                Open it
              </button>
            </p>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Industry">
              <Input value={f.industry} onChange={set("industry")} placeholder="e.g. Banking, IT services" />
            </Field>
            <Field label="Location">
              <Input value={f.location} onChange={set("location")} placeholder="e.g. Dubai" />
            </Field>
            <Field label="Website">
              <Input value={f.website} onChange={set("website")} placeholder="company.com" />
            </Field>
            <Field label="How did we find them?">
              <Input value={f.source} onChange={set("source")} placeholder="LinkedIn, referral, event…" />
            </Field>
            <Field label="Owner">
              <select className={selectClass} value={f.ownerId || me} onChange={set("ownerId")}>
                {people?.map((p) => (
                  <option key={p._id} value={p._id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Priority">
              <select className={selectClass} value={f.priority} onChange={set("priority")}>
                <option value="normal">Normal</option>
                <option value="high">High</option>
              </select>
            </Field>
          </div>
          <Field label="What might they hire for?">
            <textarea className={textareaClass} value={f.hiringNeeds} onChange={set("hiringNeeds")} placeholder="e.g. Java developers, 10–20 a year" />
          </Field>
          <fieldset className="rounded-md border border-border p-3">
            <legend className="px-1 text-sm font-semibold">Main contact (optional)</legend>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Name">
                <Input value={f.cName} onChange={set("cName")} />
              </Field>
              <Field label="Job title">
                <Input value={f.cTitle} onChange={set("cTitle")} placeholder="e.g. HR Head" />
              </Field>
              <Field label="Email">
                <Input type="email" value={f.cEmail} onChange={set("cEmail")} />
              </Field>
              <Field label="Phone">
                <Input value={f.cPhone} onChange={set("cPhone")} />
              </Field>
              <Field label="LinkedIn">
                <Input value={f.cLinkedin} onChange={set("cLinkedin")} placeholder="linkedin.com/in/…" />
              </Field>
            </div>
          </fieldset>
          {banner}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" form="add-company" disabled={f.name.trim().length < 2}>
            Add company
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ===================== One company =====================

type Detail = NonNullable<ReturnType<typeof useDetail>>;
function useDetail(id: string) {
  return useQuery(api.outreach.detail, { prospectId: id });
}

export function OutreachCompany({ prospectId: rawId }: { prospectId: string }) {
  const data = useDetail(rawId);
  const people = useQuery(api.tracker.listRecruiters);
  const update = useMutation(api.outreach.update);
  const remove = useMutation(api.outreach.remove);
  const addNote = useMutation(api.outreach.addNote);
  const { save, banner } = useSaver();
  const [note, setNote] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (data === undefined) return <p className="mt-6 text-sm text-muted-foreground">Loading...</p>;
  if (data === null) {
    return (
      <div className="mt-10 text-center">
        <p className="text-sm text-muted-foreground">This company couldn&rsquo;t be found — it may have been deleted.</p>
        <Button variant="outline" className="mt-4" onClick={() => navigate("/recruiter/outreach")}>
          Back to outreach
        </Button>
      </div>
    );
  }
  const id = data.prospectId;

  return (
    <div className="mt-6 flex flex-col gap-6">
      <div>
        <Link href="/recruiter/outreach" className="text-sm font-medium text-muted-foreground hover:text-foreground">
          &larr; Outreach
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-extrabold tracking-tight text-foreground">{data.name}</h1>
          <StageBadge stage={data.stage} />
          {data.priority === "high" && <span className="rounded bg-red-600 px-1.5 py-0.5 text-xs font-bold text-white">High priority</span>}
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {[data.industry, data.location, data.size && `${data.size} people`].filter(Boolean).join(" · ") || "No details yet"}
          {data.website && (
            <>
              {" · "}
              <a href={data.website} target="_blank" rel="noopener noreferrer" className="font-medium text-primary hover:underline">
                Website
              </a>
            </>
          )}
          {data.lastTouchedAt ? ` · last contacted ${timeAgo(data.lastTouchedAt)}` : " · not contacted yet"}
        </p>
        {banner}
      </div>

      {data.stage === "won" && data.clientId && (
        <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-4 text-sm text-emerald-900">
          <span className="font-semibold">{data.clientName} is now a client.</span> When they send a requirement, post the job
          and pick them as the client — it will show in the{" "}
          <Link href={`/recruiter/tracker?client=${data.clientId}`} className="font-semibold underline">
            requirement tracker
          </Link>
          .
        </div>
      )}

      <Card title="Where things stand">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Stage">
            <select
              className={selectClass}
              value={data.stage}
              onChange={(e) => void save(() => update({ prospectId: id, stage: e.target.value as Stage }))}
            >
              {STAGES.map((s) => (
                <option key={s} value={s}>
                  {STAGE_LABEL[s]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Owner">
            <select
              className={selectClass}
              value={data.ownerId ?? ""}
              onChange={(e) => void save(() => update({ prospectId: id, ownerId: (e.target.value || null) as Id<"users"> | null }))}
            >
              <option value="" disabled>
                Choose owner…
              </option>
              {people?.map((p) => (
                <option key={p._id} value={p._id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={data.stage === "not_now" ? "Check back on" : "Next follow-up"}>
            <Input
              type="date"
              className="h-9"
              value={data.followUpDate ?? ""}
              disabled={FINISHED.includes(data.stage)}
              onChange={(e) => void save(() => update({ prospectId: id, followUpDate: e.target.value || null }))}
            />
          </Field>
          <Field label="Priority">
            <select
              className={selectClass}
              value={data.priority}
              onChange={(e) => void save(() => update({ prospectId: id, priority: e.target.value as "high" | "normal" }))}
            >
              <option value="normal">Normal</option>
              <option value="high">High</option>
            </select>
          </Field>
        </div>
        {(data.stage === "lost" || data.stage === "not_now") && (
          <ReasonField key={data.lostReason} prospectId={id} initial={data.lostReason} stage={data.stage} save={save} />
        )}
        {data.stage !== "won" && (
          <p className="mt-3 text-xs text-muted-foreground">
            Setting the stage to <strong>Won</strong> makes them a client in the requirement tracker automatically.
          </p>
        )}
      </Card>

      <LogTouch data={data} save={save} />
      <WriteEmail data={data} save={save} />
      <Contacts data={data} save={save} />
      <Details key={`${data.name}|${data.industry}|${data.location}|${data.size}|${data.website}|${data.source}|${data.hiringNeeds}`} data={data} save={save} />

      <Card title="Activity">
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save(() => addNote({ prospectId: id, text: note })).then((ok) => ok && setNote(""));
          }}
        >
          <textarea
            className={textareaClass}
            placeholder="Add a note — e.g. “HR head is on leave till the 20th, try their deputy”"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            aria-label="New note"
          />
          <Button type="submit" size="sm" className="self-start" disabled={note.trim().length === 0}>
            Add note
          </Button>
        </form>
        {data.activity.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">No activity yet.</p>
        ) : (
          <ol className="mt-4 flex flex-col gap-3">
            {data.activity.map((a) => (
              <li key={a._id} className={`border-l-2 pl-3 ${a.kind === "touch" ? "border-primary" : "border-border"}`}>
                <p className={`whitespace-pre-wrap text-sm ${a.kind === "change" ? "text-muted-foreground" : "text-foreground"}`}>
                  {a.kind === "touch" && <span className="font-semibold">Contacted: </span>}
                  {a.text}
                </p>
                <p className="text-xs text-muted-foreground">
                  {a.who} · {new Date(a.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                </p>
              </li>
            ))}
          </ol>
        )}
      </Card>

      <div className="flex justify-end">
        {confirmDelete ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>Delete {data.name} and all its notes for everyone?</span>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => void save(() => remove({ prospectId: id })).then((ok) => ok && navigate("/recruiter/outreach"))}
            >
              Yes, delete
            </Button>
            <Button size="sm" variant="outline" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <button className="text-sm text-muted-foreground hover:text-red-700 hover:underline" onClick={() => setConfirmDelete(true)}>
            Delete this company
          </button>
        )}
      </div>
    </div>
  );
}

type Save = (fn: () => Promise<unknown>) => Promise<boolean>;

function ReasonField({ prospectId, initial, stage, save }: { prospectId: Id<"prospects">; initial: string; stage: Stage; save: Save }) {
  const update = useMutation(api.outreach.update);
  const [value, setValue] = useState(initial);
  return (
    <form
      className="mt-3 flex flex-wrap items-end gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void save(() => update({ prospectId, lostReason: value }));
      }}
    >
      <label className="flex min-w-[16rem] flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
        {stage === "lost" ? "Why did we lose them?" : "Why not now?"}
        <Input value={value} onChange={(e) => setValue(e.target.value)} placeholder={stage === "lost" ? "e.g. Went with another agency" : "e.g. Hiring freeze till April"} />
      </label>
      <Button type="submit" size="sm" variant="outline" disabled={value === initial}>
        Save
      </Button>
    </form>
  );
}

function LogTouch({ data, save }: { data: Detail; save: Save }) {
  const logTouch = useMutation(api.outreach.logTouch);
  const [kind, setKind] = useState<TouchKind>("email");
  const [note, setNote] = useState("");
  const [when, setWhen] = useState(localToday);
  const [next, setNext] = useState(() => addDays(localToday(), 3));
  if (FINISHED.includes(data.stage)) return null;
  return (
    <Card title="Log a contact">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save(() =>
            logTouch({ prospectId: data.prospectId, touchKind: kind, note, happenedOn: when || undefined, followUpDate: next || null }),
          ).then(
            (ok) => {
              if (ok) {
                setNote("");
                setWhen(localToday());
                setNext(addDays(localToday(), 3));
              }
            },
          );
        }}
      >
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="How did you contact them?">
          {(Object.keys(TOUCH_LABEL) as TouchKind[]).map((k) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={kind === k}
              onClick={() => setKind(k)}
              className={`rounded-full border px-3 py-1 text-sm ${kind === k ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}
            >
              {TOUCH_LABEL[k]}
            </button>
          ))}
        </div>
        <textarea
          className={textareaClass}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="What happened? e.g. “Sent intro email to Priya” or “Called, asked to call back next week”. For an email you sent earlier, change the date below."
          aria-label="What happened"
        />
        <div className="flex flex-wrap items-end gap-3">
          <Field label="When did it happen?">
            <Input
              type="date"
              className="h-9"
              value={when}
              max={localToday()}
              onChange={(e) => {
                setWhen(e.target.value);
                if (e.target.value) setNext(addDays(e.target.value < localToday() ? localToday() : e.target.value, 3));
              }}
            />
          </Field>
          <Field label="Next follow-up">
            <Input type="date" className="h-9" value={next} onChange={(e) => setNext(e.target.value)} />
          </Field>
          <Button type="submit">Log it</Button>
          {data.stage === "to_contact" && (
            <p className="text-xs text-muted-foreground">This moves the company to &ldquo;Contacted&rdquo;.</p>
          )}
        </div>
      </form>
    </Card>
  );
}

// Fills a template's {placeholders} for one contact.
function fillTemplate(s: string, vars: Record<string, string>) {
  return s.replace(/\{(\w+)\}/g, (m, key: string) => (key in vars ? vars[key] : m));
}

function WriteEmail({ data, save }: { data: Detail; save: Save }) {
  const templates = useQuery(api.outreach.listTemplates);
  const people = useQuery(api.tracker.listRecruiters);
  const logTouch = useMutation(api.outreach.logTouch);
  const [templateId, setTemplateId] = useState("");
  const [contactId, setContactId] = useState("");
  const [copied, setCopied] = useState(false);
  const [opened, setOpened] = useState(false);

  const withEmail = data.contacts.filter((c) => c.email);
  if (FINISHED.includes(data.stage)) return null;
  const template = templates?.find((t) => t._id === templateId) ?? null;
  const contact = withEmail.find((c) => c._id === contactId) ?? withEmail[0] ?? null;
  const vars = {
    first_name: contact?.name.split(" ")[0] ?? "",
    name: contact?.name ?? "",
    title: contact?.title ?? "",
    company: data.name,
    my_name: people?.find((p) => p.isMe)?.name ?? "",
  };
  const subject = template ? fillTemplate(template.subject, vars) : "";
  const body = template ? fillTemplate(template.body, vars) : "";
  const mailto = contact && template
    ? `mailto:${contact.email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
    : "";

  return (
    <Card title="Write an email">
      {templates && templates.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No templates yet.{" "}
          <Link href="/recruiter/outreach/templates" className="font-medium text-primary hover:underline">
            Create one
          </Link>{" "}
          — e.g. an intro email — and it will appear here, filled in for this company.
        </p>
      ) : withEmail.length === 0 ? (
        <p className="text-sm text-muted-foreground">Add a contact with an email address below to write to them.</p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Template">
              <select className={selectClass} value={templateId} onChange={(e) => { setTemplateId(e.target.value); setOpened(false); }}>
                <option value="">Choose a template…</option>
                {templates?.map((t) => (
                  <option key={t._id} value={t._id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="To">
              <select className={selectClass} value={contact?._id ?? ""} onChange={(e) => { setContactId(e.target.value); setOpened(false); }}>
                {withEmail.map((c) => (
                  <option key={c._id} value={c._id}>
                    {c.name} ({c.email})
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {template && contact && (
            <>
              <div className="rounded-md border border-border bg-background p-3 text-sm">
                <p>
                  <span className="text-muted-foreground">Subject:</span> <span className="font-semibold">{subject}</span>
                </p>
                <p className="mt-2 whitespace-pre-wrap">{body}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button asChild onClick={() => setOpened(true)}>
                  <a href={mailto}>Open in my email app</a>
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard.writeText(`Subject: ${subject}\n\n${body}`).then(() => {
                      setCopied(true);
                      setOpened(true);
                      setTimeout(() => setCopied(false), 2000);
                    });
                  }}
                >
                  {copied ? "Copied ✓" : "Copy text"}
                </Button>
                {opened && (
                  <Button
                    variant="outline"
                    onClick={() =>
                      void save(() =>
                        logTouch({
                          prospectId: data.prospectId,
                          touchKind: "email",
                          note: `Sent “${template.name}” to ${contact.name}`,
                          followUpDate: addDays(localToday(), 3),
                        }),
                      ).then((ok) => ok && setOpened(false))
                    }
                  >
                    I sent it — log it
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                The email opens in your own email app for you to check and send — the portal never sends outreach emails
                itself. That keeps Netlink&rsquo;s everyday email out of spam folders.
              </p>
            </>
          )}
        </div>
      )}
    </Card>
  );
}

type ContactForm = { name: string; title: string; email: string; phone: string; linkedin: string };
const emptyContact: ContactForm = { name: "", title: "", email: "", phone: "", linkedin: "" };

function ContactFields({ value, onChange }: { value: ContactForm; onChange: (v: ContactForm) => void }) {
  const set = (k: keyof ContactForm) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <Field label="Name *">
        <Input required value={value.name} onChange={set("name")} />
      </Field>
      <Field label="Job title">
        <Input value={value.title} onChange={set("title")} />
      </Field>
      <Field label="Email">
        <Input type="email" value={value.email} onChange={set("email")} />
      </Field>
      <Field label="Phone">
        <Input value={value.phone} onChange={set("phone")} />
      </Field>
      <Field label="LinkedIn">
        <Input value={value.linkedin} onChange={set("linkedin")} placeholder="linkedin.com/in/…" />
      </Field>
    </div>
  );
}

// Copies the address instead of opening a mail app.
function CopyEmail({ email }: { email: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title="Copy to clipboard"
      className="ml-1 rounded border border-border px-1.5 py-0.5 text-xs font-medium text-foreground hover:bg-muted"
      onClick={() => {
        void navigator.clipboard.writeText(email).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? "Copied ✓" : "Copy to clipboard"}
    </button>
  );
}

function Contacts({ data, save }: { data: Detail; save: Save }) {
  const addContact = useMutation(api.outreach.addContact);
  const updateContact = useMutation(api.outreach.updateContact);
  const removeContact = useMutation(api.outreach.removeContact);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState<ContactForm>(emptyContact);
  const [editing, setEditing] = useState<Id<"prospectContacts"> | null>(null);
  const [editForm, setEditForm] = useState<ContactForm>(emptyContact);

  return (
    <Card
      title="People"
      action={
        !adding && (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            + Add person
          </Button>
        )
      }
    >
      {adding && (
        <form
          className="mb-4 flex flex-col gap-2 rounded-md border border-border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save(() => addContact({ prospectId: data.prospectId, ...form })).then((ok) => {
              if (ok) {
                setAdding(false);
                setForm(emptyContact);
              }
            });
          }}
        >
          <ContactFields value={form} onChange={setForm} />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={!form.name.trim()}>
              Add
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {data.contacts.length === 0 && !adding ? (
        <p className="text-sm text-muted-foreground">No one added yet. Add the person you&rsquo;re talking to — e.g. their HR head.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {data.contacts.map((c) =>
            editing === c._id ? (
              <li key={c._id}>
                <form
                  className="flex flex-col gap-2 rounded-md border border-border p-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void save(() => updateContact({ contactId: c._id, ...editForm })).then((ok) => ok && setEditing(null));
                  }}
                >
                  <ContactFields value={editForm} onChange={setEditForm} />
                  <div className="flex gap-2">
                    <Button type="submit" size="sm" disabled={!editForm.name.trim()}>
                      Save
                    </Button>
                    <Button type="button" size="sm" variant="outline" onClick={() => setEditing(null)}>
                      Cancel
                    </Button>
                  </div>
                </form>
              </li>
            ) : (
              <li key={c._id} className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3 last:border-0">
                <div className="text-sm">
                  <p className="font-semibold text-foreground">
                    {c.name}
                    {c.title && <span className="font-normal text-muted-foreground">, {c.title}</span>}
                    {c.isPrimary && <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs font-medium">Main contact</span>}
                  </p>
                  <p className="text-muted-foreground">
                    {c.email && (
                      <>
                        <span className="select-all">{c.email}</span> <CopyEmail email={c.email} />
                      </>
                    )}
                    {c.email && c.phone && " · "}
                    {c.phone && (
                      <a href={`tel:${c.phone.replace(/[^\d+]/g, "")}`} className="hover:underline">
                        {c.phone}
                      </a>
                    )}
                    {(c.email || c.phone) && c.linkedin && " · "}
                    {c.linkedin && (
                      <a href={c.linkedin} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
                        LinkedIn
                      </a>
                    )}
                  </p>
                </div>
                <div className="flex gap-3 text-xs">
                  {!c.isPrimary && (
                    <button className="text-muted-foreground hover:text-foreground hover:underline" onClick={() => void save(() => updateContact({ contactId: c._id, name: c.name, title: c.title, email: c.email, phone: c.phone, linkedin: c.linkedin, isPrimary: true }))}>
                      Make main contact
                    </button>
                  )}
                  <button
                    className="text-muted-foreground hover:text-foreground hover:underline"
                    onClick={() => {
                      setEditing(c._id);
                      setEditForm({ name: c.name, title: c.title, email: c.email, phone: c.phone, linkedin: c.linkedin });
                    }}
                  >
                    Edit
                  </button>
                  <button className="text-muted-foreground hover:text-red-700 hover:underline" onClick={() => void save(() => removeContact({ contactId: c._id }))}>
                    Remove
                  </button>
                </div>
              </li>
            ),
          )}
        </ul>
      )}
    </Card>
  );
}

function Details({ data, save }: { data: Detail; save: Save }) {
  const update = useMutation(api.outreach.update);
  const initial = {
    name: data.name,
    industry: data.industry,
    location: data.location,
    size: data.size,
    website: data.website,
    source: data.source,
    hiringNeeds: data.hiringNeeds,
  };
  const [f, setF] = useState(initial);
  const set = (k: keyof typeof initial) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const changed = (Object.keys(initial) as (keyof typeof initial)[]).some((k) => f[k] !== initial[k]);
  return (
    <Card title="Company details">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save(() => update({ prospectId: data.prospectId, ...f }));
        }}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Company name">
            <Input value={f.name} onChange={set("name")} />
          </Field>
          <Field label="Industry">
            <Input value={f.industry} onChange={set("industry")} />
          </Field>
          <Field label="Location">
            <Input value={f.location} onChange={set("location")} />
          </Field>
          <Field label="Company size (people)">
            <Input value={f.size} onChange={set("size")} placeholder="e.g. 200–500" />
          </Field>
          <Field label="Website">
            <Input value={f.website} onChange={set("website")} />
          </Field>
          <Field label="How did we find them?">
            <Input value={f.source} onChange={set("source")} />
          </Field>
        </div>
        <Field label="What might they hire for?">
          <textarea className={textareaClass} value={f.hiringNeeds} onChange={set("hiringNeeds")} />
        </Field>
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={!changed}>
            Save details
          </Button>
          {changed && (
            <Button type="button" size="sm" variant="outline" onClick={() => setF(initial)}>
              Undo changes
            </Button>
          )}
        </div>
      </form>
    </Card>
  );
}

// ===================== Email templates =====================

const PLACEHOLDERS = [
  ["{first_name}", "contact's first name"],
  ["{name}", "contact's full name"],
  ["{title}", "contact's job title"],
  ["{company}", "company name"],
  ["{my_name}", "your name"],
] as const;

const STARTER = {
  name: "First intro",
  subject: "Hiring support for {company}",
  body: "Hi {first_name},\n\nI'm {my_name} from Netlink Group. We help companies like {company} find and hire skilled people quickly — from single specialist roles to whole teams.\n\nAre you hiring for any roles at the moment, or expecting to in the next few months? I'd be glad to share how we could help.\n\nBest regards,\n{my_name}\nNetlink Group",
};

export function OutreachTemplates() {
  const templates = useQuery(api.outreach.listTemplates);
  const saveTemplate = useMutation(api.outreach.saveTemplate);
  const deleteTemplate = useMutation(api.outreach.deleteTemplate);
  const { save, banner } = useSaver();
  const [editing, setEditing] = useState<{ id: Id<"outreachTemplates"> | null; name: string; subject: string; body: string } | null>(null);

  return (
    <div className="mt-6">
      <h1 className="text-3xl font-extrabold tracking-tight text-foreground">Email templates</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Ready-made outreach emails. On a company&rsquo;s page, pick one and it&rsquo;s filled in for that person, then opens in your
        own email app to check and send.
      </p>
      <SubNav active="templates" />
      {banner}

      {editing ? (
        <form
          className="mt-6 flex flex-col gap-3 rounded-lg border border-border bg-card p-4 shadow-sm"
          onSubmit={(e) => {
            e.preventDefault();
            void save(() =>
              saveTemplate({ templateId: editing.id ?? undefined, name: editing.name, subject: editing.subject, body: editing.body }),
            ).then((ok) => ok && setEditing(null));
          }}
        >
          <Field label="Template name (only your team sees this)">
            <Input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="e.g. First intro" />
          </Field>
          <Field label="Subject">
            <Input value={editing.subject} onChange={(e) => setEditing({ ...editing, subject: e.target.value })} />
          </Field>
          <Field label="Email text">
            <textarea className={`${textareaClass} min-h-[14rem]`} value={editing.body} onChange={(e) => setEditing({ ...editing, body: e.target.value })} />
          </Field>
          <div className="rounded-md bg-muted/60 p-3 text-xs text-muted-foreground">
            <p className="font-semibold text-foreground">Words in curly brackets are filled in for you:</p>
            <ul className="mt-1 grid grid-cols-1 gap-0.5 sm:grid-cols-2">
              {PLACEHOLDERS.map(([k, d]) => (
                <li key={k}>
                  <code className="font-semibold">{k}</code> — {d}
                </li>
              ))}
            </ul>
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={!editing.name.trim() || !editing.subject.trim() || !editing.body.trim()}>
              Save template
            </Button>
            <Button type="button" variant="outline" onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="mt-6 flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setEditing({ id: null, name: "", subject: "", body: "" })}>+ New template</Button>
            {templates && templates.length === 0 && (
              <Button variant="outline" onClick={() => setEditing({ id: null, ...STARTER })}>
                Start from an example intro email
              </Button>
            )}
          </div>
          {templates === undefined ? (
            <p className="text-sm text-muted-foreground">Loading...</p>
          ) : templates.length === 0 ? (
            <p className="text-sm text-muted-foreground">No templates yet.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {templates.map((t) => (
                <li key={t._id} className="rounded-lg border border-border bg-card p-4 shadow-sm">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <p className="font-bold text-foreground">{t.name}</p>
                      <p className="text-sm text-muted-foreground">Subject: {t.subject}</p>
                    </div>
                    <div className="flex gap-3 text-sm">
                      <button className="text-primary hover:underline" onClick={() => setEditing({ id: t._id, name: t.name, subject: t.subject, body: t.body })}>
                        Edit
                      </button>
                      <button
                        className="text-muted-foreground hover:text-red-700 hover:underline"
                        onClick={() => {
                          if (window.confirm(`Delete the template “${t.name}”?`)) void save(() => deleteTemplate({ templateId: t._id }));
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                  <p className="mt-2 line-clamp-3 whitespace-pre-wrap text-sm text-muted-foreground">{t.body}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// ===================== Import =====================

// Spreadsheet column names we recognise (lowercased, spaces/punctuation removed).
const COLUMN_ALIASES: Record<string, string[]> = {
  company: ["company", "companyname", "organisation", "organization", "account", "client"],
  industry: ["industry", "sector"],
  location: ["location", "city", "country", "region"],
  size: ["size", "companysize", "employees", "headcount"],
  website: ["website", "web", "url", "domain"],
  source: ["source", "leadsource", "foundvia"],
  hiringNeeds: ["hiringneeds", "needs", "roles"],
  contactName: ["contact", "contactname", "name", "person", "fullname"],
  contactTitle: ["title", "jobtitle", "designation", "position", "role"],
  contactEmail: ["email", "emailaddress", "contactemail", "mail"],
  contactPhone: ["phone", "mobile", "phonenumber", "contactnumber"],
  contactLinkedin: ["linkedin", "linkedinurl", "linkedinprofile"],
  contactedOn: ["contactedon", "contacted", "datesent", "senton", "sentdate", "emailsent", "lastcontacted", "date"],
  followUpOn: ["followupon", "followup", "nextfollowup", "followupdate", "followupby"],
  notes: ["notes", "note", "comments", "comment", "remarks"],
};

const DATE_FIELDS = ["contactedOn", "followUpOn"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// Reads the date styles Excel usually saves: 02/12/2026 (day first, the
// Indian way), 2026-12-02, 2-Dec-2026, 2 Dec 2026, Dec 2 2026. A first
// number over 12 can only be a day; a second number over 12 means the
// sheet is month-first (US style). Returns "YYYY-MM-DD", or null if unreadable.
function parseDay(raw: string): string | null {
  const t = raw.trim();
  let y: number, m: number, d: number;
  let match = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (match) [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else if ((match = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/))) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    y = Number(match[3]);
    [d, m] = b > 12 && a <= 12 ? [b, a] : [a, b];
  } else if ((match = t.match(/^(\d{1,2})[\s-]+([a-z]{3})[a-z]*[\s,-]+(\d{2,4})$/i))) {
    [d, m, y] = [Number(match[1]), MONTHS.indexOf(match[2].toLowerCase()) + 1, Number(match[3])];
  } else if ((match = t.match(/^([a-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{2,4})$/i))) {
    [m, d, y] = [MONTHS.indexOf(match[1].toLowerCase()) + 1, Number(match[2]), Number(match[3])];
  } else return null;
  if (y < 100) y += 2000;
  const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const check = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(check.getTime()) && check.toISOString().slice(0, 10) === iso ? iso : null;
}

type ImportRow = { company: string } & Partial<Record<Exclude<keyof typeof COLUMN_ALIASES, "company">, string>>;
type Parsed = { rows: ImportRow[]; matched: string[]; error: string | null; guessed: string[] };

// Header words that only partly match, e.g. "Email ID", "Name of company",
// "HR contact email". Checked in this order, so "Company email" counts as an email.
const LOOSE_MATCH: [string, string[]][] = [
  ["contactEmail", ["email", "mailid", "emailid"]],
  ["contactLinkedin", ["linkedin"]],
  ["contactPhone", ["phone", "mobile", "contactno", "number"]],
  ["website", ["website", "url"]],
  ["followUpOn", ["followup"]],
  ["contactedOn", ["contacted", "sent"]],
  ["company", ["company", "organi", "client", "account", "firm", "employer", "business"]],
  ["contactTitle", ["designation", "title", "position"]],
  ["contactName", ["contact", "person", "name", "hr", "spoc"]],
  ["notes", ["note", "comment", "remark", "status"]],
  ["industry", ["industry", "sector"]],
  ["location", ["location", "city", "country"]],
];

const norm = (h: string) => h.toLowerCase().replace(/[^a-z]/g, "");
const EMAIL_RE = /[\w.+'-]+@[\w-]+(\.[\w-]+)+/g;
const HAS_EMAIL = /[\w.+'-]+@[\w-]+(\.[\w-]+)+/;

function matchColumns(header: string[]): Record<string, number> {
  const h = header.map(norm);
  const colOf: Record<string, number> = {};
  const taken = new Set<number>();
  for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
    const idx = h.findIndex((x, i) => !taken.has(i) && aliases.includes(x));
    if (idx !== -1) {
      colOf[field] = idx;
      taken.add(idx);
    }
  }
  for (const [field, words] of LOOSE_MATCH) {
    if (colOf[field] !== undefined) continue;
    const idx = h.findIndex((x, i) => !taken.has(i) && x !== "" && words.some((w) => x.includes(w)));
    if (idx !== -1) {
      colOf[field] = idx;
      taken.add(idx);
    }
  }
  return colOf;
}

// Excel saves dates as a day count from 1900 (46358 = 2026-12-02).
function excelSerialDay(v: string): string | null {
  if (!/^\d{5}(\.\d+)?$/.test(v)) return null;
  const n = Math.floor(Number(v));
  if (n < 36526 || n > 73051) return null; // years 2000–2099
  return new Date(Date.UTC(1899, 11, 30) + n * 86400000).toISOString().slice(0, 10);
}

// Scores one table: finds its header row (it may sit below a title line),
// matches the columns and turns the rest into rows.
function tableToRows(table: string[][]): Parsed & { score: number } {
  let best: (Parsed & { score: number }) | null = null;
  for (let hr = 0; hr < Math.min(table.length - 1, 10); hr++) {
    const colOf = matchColumns(table[hr]);
    const body = table.slice(hr + 1);
    const guessed: string[] = [];
    // No column called "email"? Use the column that's mostly email addresses.
    if (colOf.contactEmail === undefined) {
      const width = Math.max(...body.map((r) => r.length), 0);
      for (let c = 0; c < width; c++) {
        if (Object.values(colOf).includes(c)) continue;
        const filled = body.filter((r) => (r[c] ?? "").trim());
        if (filled.length > 0 && filled.filter((r) => HAS_EMAIL.test(r[c])).length >= filled.length / 2) {
          colOf.contactEmail = c;
          guessed.push("contactEmail");
          break;
        }
      }
    }
    const score = Object.keys(colOf).length + (colOf.company !== undefined ? 10 : 0);
    if (best && score <= best.score) continue;
    const rows: ImportRow[] = [];
    for (const r of body) {
      const out: Record<string, string> = {};
      for (const [field, idx] of Object.entries(colOf)) {
        const val = (r[idx] ?? "").trim();
        if (!val) continue;
        // An unreadable date is passed on as-is, so the row is reported
        // back as a problem instead of silently losing the date.
        out[field] = DATE_FIELDS.includes(field) ? (excelSerialDay(val) ?? parseDay(val) ?? val) : val;
      }
      if (!out.company) continue;
      // A company cell holding a web link ("http://www.arabbank.com.au")
      // becomes the name "arabbank.com.au", with the link kept as the website.
      const link = out.company.match(/^(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)\/?\S*$/i);
      if (link && (/^https?:\/\/|^www\./i.test(out.company) || !/\s/.test(out.company))) {
        if (!out.website) out.website = /^https?:\/\//i.test(out.company) ? out.company : `https://${out.company}`;
        out.company = link[1].toLowerCase();
      }
      // Several emails in one cell → one contact each, same company.
      const emails = out.contactEmail?.match(EMAIL_RE) ?? [];
      if (emails.length > 1) {
        emails.forEach((e, i) => {
          const copy: Record<string, string> = { ...out, contactEmail: e };
          if (i > 0) {
            // The name/title on the row belong to the first email only.
            delete copy.contactName;
            delete copy.contactTitle;
            delete copy.contactPhone;
            delete copy.contactLinkedin;
          }
          rows.push(copy as ImportRow);
        });
      } else {
        if (emails.length === 1) out.contactEmail = emails[0];
        rows.push(out as ImportRow);
      }
    }
    best = { rows, matched: Object.keys(colOf), guessed, error: null, score };
  }
  return best ?? { rows: [], matched: [], guessed: [], error: null, score: 0 };
}

// Picks the table in the file that looks most like a company list.
function toImportRows(tables: string[][][]): Parsed {
  const candidates = tables.filter((t) => t.length >= 2).map(tableToRows);
  if (candidates.length === 0) return { rows: [], matched: [], guessed: [], error: "Couldn't find a table with a header row and at least one company." };
  const best = candidates.reduce((a, b) => (b.score > a.score || (b.score === a.score && b.rows.length > a.rows.length) ? b : a));
  if (!best.matched.includes("company")) {
    return { ...best, rows: [], error: "Couldn't find a “Company” column. Make sure the table's first row has a heading like “Company” or “Company name”." };
  }
  if (best.rows.length === 0) return { ...best, error: "Found the Company column, but no company names under it." };
  return best;
}

const FIELD_LABEL: Record<string, string> = {
  company: "Company",
  industry: "Industry",
  location: "Location",
  size: "Size",
  website: "Website",
  source: "Source",
  hiringNeeds: "Hiring needs",
  contactName: "Contact name",
  contactTitle: "Job title",
  contactEmail: "Email",
  contactPhone: "Phone",
  contactLinkedin: "LinkedIn",
  contactedOn: "Contacted on",
  followUpOn: "Follow up on",
  notes: "Notes",
};

const SAMPLE_CSV =
  "Company,Contact name,Job title,Email,Contacted on,Follow up on,Notes,Industry,Location,Website\n" +
  "Example Corp,Priya Shah,HR Head,priya@example.com,02/12/2026,16/12/2026,Sent intro email,IT services,Dubai,example.com\n" +
  "Sample Bank,Rahul Mehta,Talent Lead,rahul@samplebank.com,,,Not contacted yet,Banking,Mumbai,samplebank.com\n";

export function OutreachImport() {
  const people = useQuery(api.tracker.listRecruiters);
  const importBatch = useMutation(api.outreach.importBatch);
  const [fileName, setFileName] = useState("");
  const [parsed, setParsed] = useState<Parsed | null>(null);
  const [ownerId, setOwnerId] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<{ added: number; contactsAdded: number; alreadyThere: number; touchesLogged: number; problems: { company: string; reason: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const me = people?.find((p) => p.isMe)?._id ?? "";

  async function runImport() {
    if (!parsed) return;
    setError(null);
    setResult(null);
    const total = { added: 0, contactsAdded: 0, alreadyThere: 0, touchesLogged: 0, problems: [] as { company: string; reason: string }[] };
    try {
      for (let i = 0; i < parsed.rows.length; i += 100) {
        setProgress(i);
        const r = await importBatch({ rows: parsed.rows.slice(i, i + 100), ownerId: (ownerId || me || undefined) as Id<"users"> | undefined });
        total.added += r.added;
        total.contactsAdded += r.contactsAdded;
        total.alreadyThere += r.alreadyThere;
        total.touchesLogged += r.touchesLogged;
        total.problems.push(...r.problems);
      }
      setResult(total);
      setParsed(null);
      setFileName("");
    } catch (err) {
      setError(errorMessage(err, "The import stopped part-way — rows before the problem were saved. Please try again."));
      setResult(total);
    } finally {
      setProgress(null);
    }
  }

  return (
    <div className="mt-6">
      <h1 className="text-3xl font-extrabold tracking-tight text-foreground">Import a list</h1>
      <p className="mt-1 text-sm text-muted-foreground">Add many companies in one go, from Excel, Word or CSV.</p>
      <SubNav active="import" />

      <ol className="mt-6 flex list-decimal flex-col gap-1 pl-5 text-sm text-foreground">
        <li>
          Use any <strong>Excel (.xlsx)</strong>, <strong>Word (.docx)</strong> or <strong>CSV</strong> file with a table, or copy
          the table and paste it in the box below. The table&rsquo;s first row needs headings — at least a{" "}
          <strong>Company</strong> column. Email, Contact name, Job title, Phone, Website and similar headings are picked up
          automatically (&ldquo;Email ID&rdquo;, &ldquo;Company name&rdquo; and so on work too).{" "}
          <a
            href={`data:text/csv;charset=utf-8,${encodeURIComponent(SAMPLE_CSV)}`}
            download="outreach-sample.csv"
            className="font-medium text-primary hover:underline"
          >
            Download an example
          </a>
        </li>
        <li>
          <strong>Emails you&rsquo;ve already sent?</strong> Add <strong>Contacted on</strong> (the date you sent it),{" "}
          <strong>Follow up on</strong> and <strong>Notes</strong> columns. Those companies come in as &ldquo;Contacted&rdquo; on
          that date, with a follow-up — a week after the email if you leave Follow up on empty. Dates like 02/12/2026 are read
          day first.
        </li>
        <li>Check the preview, and press Import. Nothing is saved until you do.</li>
      </ol>

      <div className="mt-4 flex flex-wrap items-end gap-3 rounded-lg border border-border bg-card p-4 shadow-sm">
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">File (Excel, Word or CSV)</span>
          <input
            type="file"
            accept=".xlsx,.xlsm,.docx,.csv,.tsv,.txt,.htm,.html,.xls,.doc"
            className="text-sm"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              setResult(null);
              setError(null);
              setParsed(null);
              if (!file) return;
              if (file.size > 10 * 1024 * 1024) {
                setError("That file is over 10 MB — split it into smaller files.");
                return;
              }
              setFileName(file.name);
              readTables(file)
                .then((tables) => setParsed(toImportRows(tables)))
                .catch((err: unknown) => {
                  setFileName("");
                  setError(err instanceof Error && err.message ? err.message : "Couldn't read that file. Try copying the table and pasting it below.");
                });
            }}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Owner for new companies</span>
          <select className={selectClass} value={ownerId || me} onChange={(e) => setOwnerId(e.target.value)}>
            {people?.map((p) => (
              <option key={p._id} value={p._id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className="mt-3 flex flex-col gap-1 text-sm">
        <span className="font-medium">…or paste a table</span>
        <textarea
          rows={3}
          placeholder="Select the table in Word, Excel or your email (headings included), copy, and paste here."
          className="rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm"
          value=""
          onChange={() => {}}
          onPaste={(e) => {
            e.preventDefault();
            setResult(null);
            setError(null);
            const html = e.clipboardData.getData("text/html");
            const text = e.clipboardData.getData("text/plain");
            const fromHtml = html ? tablesFromHtml(html) : [];
            const tables = fromHtml.length > 0 ? fromHtml : text.trim() ? [parseText(text)] : [];
            setFileName("Pasted table");
            setParsed(toImportRows(tables));
          }}
        />
      </label>

      {error && (
        <p role="alert" className="mt-3 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900">
          {error}
        </p>
      )}
      {parsed?.error && (
        <p role="alert" className="mt-3 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900">
          {parsed.error}
        </p>
      )}

      {parsed && !parsed.error && (
        <div className="mt-4">
          <p className="text-sm">
            <strong>{fileName}</strong>: {parsed.rows.length} row{parsed.rows.length === 1 ? "" : "s"} found. Columns used:{" "}
            {parsed.matched.map((m) => FIELD_LABEL[m]).join(", ")}.
            {parsed.guessed.includes("contactEmail") && " (The Email column was spotted from the email addresses in it.)"}
          </p>
          <div className="mt-2 max-h-80 overflow-auto rounded-md border border-border">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-muted">
                <tr>
                  {parsed.matched.map((m) => (
                    <th key={m} className="px-2 py-1 font-semibold">
                      {FIELD_LABEL[m]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {parsed.rows.slice(0, 50).map((r, i) => (
                  <tr key={i} className="border-t border-border">
                    {parsed.matched.map((m) => {
                      const val = (r as Record<string, string>)[m] ?? "";
                      const isDate = DATE_FIELDS.includes(m) && val !== "";
                      const ok = isDate && /^\d{4}-\d{2}-\d{2}$/.test(val);
                      return (
                        <td key={m} className={`max-w-[12rem] truncate px-2 py-1 ${isDate && !ok ? "bg-red-50 text-red-900" : ""}`}>
                          {isDate ? (ok ? prettyDate(val) : `${val} — can't read this date`) : val}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {parsed.rows.length > 50 && <p className="mt-1 text-xs text-muted-foreground">Showing the first 50.</p>}
          <p className="mt-2 text-xs text-muted-foreground">
            Companies already in outreach won&rsquo;t be added twice — a new contact on that row is added to the existing company.
          </p>
          <Button className="mt-3" disabled={progress !== null || parsed.rows.length === 0} onClick={() => void runImport()}>
            {progress !== null ? `Importing… ${progress}/${parsed.rows.length}` : `Import ${parsed.rows.length} rows`}
          </Button>
        </div>
      )}

      {result && (
        <div className="mt-4 rounded-lg border border-emerald-300 bg-emerald-50 p-4 text-sm text-emerald-900">
          <p className="font-semibold">
            Added {result.added} compan{result.added === 1 ? "y" : "ies"} and {result.contactsAdded} contact
            {result.contactsAdded === 1 ? "" : "s"}.
            {result.touchesLogged > 0 && ` Logged ${result.touchesLogged} email${result.touchesLogged === 1 ? "" : "s"} already sent.`}
            {result.alreadyThere > 0 && ` ${result.alreadyThere} row${result.alreadyThere === 1 ? " was" : "s were"} for companies already in outreach.`}
          </p>
          {result.problems.length > 0 && (
            <div className="mt-2 text-red-900">
              <p className="font-semibold">{result.problems.length} row{result.problems.length === 1 ? "" : "s"} skipped:</p>
              <ul className="mt-1 list-disc pl-5">
                {result.problems.slice(0, 50).map((p, i) => (
                  <li key={i}>
                    {p.company}: {p.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <Link href="/recruiter/outreach" className="mt-2 inline-block font-semibold underline">
            See the companies
          </Link>
        </div>
      )}
    </div>
  );
}

// Small box for the dashboard: outreach follow-ups due.
export function OutreachDashboardCard() {
  const data = useBoard();
  const [today] = useState(localToday);
  if (!data || data.rows.length === 0) return null;
  const due = data.rows.filter((r) => !FINISHED.includes(r.stage) && r.followUpDate !== null && r.followUpDate <= today).length;
  const talking = data.rows.filter((r) => ["replied", "meeting", "proposal"].includes(r.stage)).length;
  return (
    <Link
      href={due > 0 ? "/recruiter/outreach?show=due" : "/recruiter/outreach"}
      className={`flex items-center justify-between gap-3 rounded-lg border p-4 text-sm shadow-sm transition ${
        due > 0 ? "border-red-300 bg-red-50 hover:border-red-500" : "border-border bg-card hover:border-primary/30"
      }`}
    >
      <span>
        <span className="font-bold text-foreground">Outreach:</span> {talking} in conversation
        {due > 0 ? (
          <>
            {" · "}
            <span className="font-semibold text-red-900">
              {due} follow-up{due === 1 ? "" : "s"} due
            </span>
          </>
        ) : (
          " · all followed up"
        )}
      </span>
      <span aria-hidden="true" className="font-semibold text-primary">
        &rarr;
      </span>
    </Link>
  );
}
