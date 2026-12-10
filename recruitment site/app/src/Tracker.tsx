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
import { STAGE_LABEL } from "@/lib/labels";
import { postedDate } from "@/lib/jobLabel";

// Requirement tracker: every job is a client requirement with a status,
// owner and next follow-up date. Shared by the whole team — any change shows
// up on everyone's screen straight away.

const REQ_STATUS_LABEL = {
  new: "New",
  working: "Working",
  submitted: "Candidates sent",
  interviewing: "Interviewing",
  on_hold: "On hold",
  filled: "Filled",
  closed: "Closed",
  cancelled: "Cancelled",
} as const;
type ReqStatus = keyof typeof REQ_STATUS_LABEL;
const STATUSES = Object.keys(REQ_STATUS_LABEL) as ReqStatus[];
const DONE: ReqStatus[] = ["filled", "closed", "cancelled"];

const STATUS_TONE: Record<ReqStatus, string> = {
  new: "bg-sky-100 text-sky-900",
  working: "bg-indigo-100 text-indigo-900",
  submitted: "bg-violet-100 text-violet-900",
  interviewing: "bg-amber-100 text-amber-900",
  on_hold: "bg-zinc-200 text-zinc-800",
  filled: "bg-emerald-100 text-emerald-900",
  closed: "bg-zinc-100 text-zinc-600",
  cancelled: "bg-zinc-100 text-zinc-600",
};

// Today in the viewer's own calendar, as YYYY-MM-DD.
function localToday() {
  return new Date().toLocaleDateString("en-CA");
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

const selectClass = "h-9 rounded-md border border-input bg-background px-2 text-sm";

// Runs a save and shows its error message in one place.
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

// ===================== Tracker list =====================

type View = "open" | "attention" | "hold" | "done" | "all";
const VIEW_LABEL: Record<View, string> = {
  attention: "Needs attention",
  open: "Open",
  hold: "On hold",
  done: "Filled / closed",
  all: "All",
};
const VIEWS = Object.keys(VIEW_LABEL) as View[];

function setParam(name: string, value: string | null) {
  const params = new URLSearchParams(window.location.search);
  if (value) params.set(name, value);
  else params.delete(name);
  const qs = params.toString();
  navigate(`/recruiter/tracker${qs ? `?${qs}` : ""}`);
}

export function TrackerBoard() {
  const viewParam = useSearchParam("view");
  const view: View = VIEWS.includes(viewParam as View) ? (viewParam as View) : "open";
  const clientFilter = useSearchParam("client") ?? "";
  const ownerParam = useSearchParam("owner");
  const grouped = useSearchParam("group") === "client";
  const [search, setSearch] = useState("");
  const [today] = useState(localToday);

  const rows = useQuery(api.tracker.board, { today });
  const clients = useQuery(api.tracker.listClients);
  const recruiters = useQuery(api.tracker.listRecruiters);
  const update = useMutation(api.tracker.updateTracking);
  const { save, banner } = useSaver();

  // Shows every owner's requirements unless one owner is picked explicitly.
  const ownerFilter = recruiters?.find((r) => r._id === ownerParam)?._id ?? "";
  const mineOrUnowned = useMemo(
    () => (rows ?? []).filter((r) => !ownerFilter || r.ownerId === ownerFilter),
    [rows, ownerFilter],
  );

  const counts = useMemo(() => {
    const c = { open: 0, attention: 0, hold: 0, done: 0, all: 0 };
    for (const r of mineOrUnowned) {
      c.all++;
      if (DONE.includes(r.status)) c.done++;
      else if (r.status === "on_hold") c.hold++;
      else c.open++;
      if (r.attention.length > 0) c.attention++;
    }
    return c;
  }, [mineOrUnowned]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = mineOrUnowned.filter((r) => {
      if (view === "open" && (DONE.includes(r.status) || r.status === "on_hold")) return false;
      if (view === "attention" && r.attention.length === 0) return false;
      if (view === "hold" && r.status !== "on_hold") return false;
      if (view === "done" && !DONE.includes(r.status)) return false;
      if (clientFilter === "none" ? r.clientId !== null : clientFilter && r.clientId !== clientFilter) return false;
      if (q && !`${r.title} ${r.clientName ?? ""} ${r.location}`.toLowerCase().includes(q)) return false;
      return true;
    });
    return list.sort(
      (a, b) =>
        Number(b.attention.length > 0) - Number(a.attention.length > 0) ||
        Number(b.priority === "high") - Number(a.priority === "high") ||
        (a.followUpDate ?? "9999").localeCompare(b.followUpDate ?? "9999") ||
        a.title.localeCompare(b.title),
    );
  }, [mineOrUnowned, view, clientFilter, search]);

  const groups = useMemo(() => {
    if (!grouped) return [{ key: "all", label: null as string | null, rows: shown }];
    const map = new Map<string, typeof shown>();
    for (const r of shown) {
      const key = r.clientName ?? "";
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(r);
    }
    return [...map.entries()]
      .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)))
      .map(([key, rs]) => ({ key: key || "none", label: key || "Client not set", rows: rs }));
  }, [shown, grouped]);

  if (rows === undefined) return <p className="mt-6 text-sm text-muted-foreground">Loading...</p>;
  if (rows === null) return <p className="mt-6 text-sm text-muted-foreground">Sign in to see the tracker.</p>;

  return (
    <div className="mt-6">
      <h1 className="text-3xl font-extrabold tracking-tight text-foreground">Requirement tracker</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Every client requirement, who owns it and when to follow up. Shared with the whole team — changes show up for everyone straight away.
      </p>

      <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Which requirements">
        {(["attention", "open", "hold", "done", "all"] as View[]).map((v) => (
          <button
            key={v}
            role="tab"
            aria-selected={view === v}
            onClick={() => setParam("view", v === "open" ? null : v)}
            className={`rounded-full border px-3 py-1 text-sm font-medium ${
              view === v
                ? "border-primary bg-primary text-primary-foreground"
                : v === "attention" && counts.attention > 0
                  ? "border-red-300 bg-red-50 text-red-900 hover:border-red-500"
                  : "border-border bg-card text-muted-foreground hover:text-foreground"
            }`}
          >
            {VIEW_LABEL[v]} <span className="tabular-nums">({counts[v]})</span>
          </button>
        ))}
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 rounded-lg border border-border bg-card p-4 shadow-sm sm:grid-cols-2 lg:grid-cols-4">
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Search</span>
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Job title, client, location" />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Client</span>
          <select className={selectClass} value={clientFilter} onChange={(e) => setParam("client", e.target.value || null)}>
            <option value="">All clients</option>
            <option value="none">Client not set</option>
            {clients?.map((c) => (
              <option key={c._id} value={c._id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Owner</span>
          <select className={selectClass} value={ownerFilter} onChange={(e) => setParam("owner", e.target.value || null)}>
            <option value="">All owners</option>
            {recruiters?.map((r) => (
              <option key={r._id} value={r._id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 self-end pb-2 text-sm font-medium">
          <input type="checkbox" checked={grouped} onChange={(e) => setParam("group", e.target.checked ? "client" : null)} />
          Group by client
        </label>
      </div>

      {banner}

      {shown.length === 0 ? (
        <p className="mt-8 text-center text-sm text-muted-foreground">
          {view === "attention" ? "Nothing needs attention right now." : "No requirements match these filters."}
        </p>
      ) : (
        groups.map((g) => (
          <section key={g.key} className="mt-6">
            {g.label && (
              <h2 className="mb-2 text-sm font-bold uppercase tracking-wide text-muted-foreground">
                {g.label} <span className="font-normal">({g.rows.length})</span>
              </h2>
            )}
            <ul className="flex flex-col gap-3">
              {g.rows.map((r) => (
                <li
                  key={r.jobId}
                  className={`rounded-lg border bg-card p-4 shadow-sm ${r.attention.length > 0 ? "border-red-300" : "border-border"}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <Link href={`/recruiter/tracker/${r.jobId}`} className="text-base font-bold text-foreground hover:underline">
                        {r.title}
                      </Link>
                      {r.priority === "high" && (
                        <span className="ml-2 rounded bg-red-600 px-1.5 py-0.5 text-xs font-bold text-white">High priority</span>
                      )}
                      <p className="text-sm text-muted-foreground">
                        {r.clientName ?? <span className="italic">Client not set</span>}
                        {r.positions ? ` · ${r.positions} position${r.positions === 1 ? "" : "s"}` : ""}
                        {` · posted ${postedDate(r.postedAt)}`}
                        {r.receivedOn ? ` · received ${prettyDate(r.receivedOn)}` : ""}
                      </p>
                    </div>
                    <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${STATUS_TONE[r.status]}`}>
                      {REQ_STATUS_LABEL[r.status]}
                    </span>
                  </div>

                  {r.attention.length > 0 && (
                    <ul className="mt-2 flex flex-wrap gap-1.5">
                      {r.attention.map((a) => (
                        <li key={a} className="rounded bg-red-50 px-2 py-0.5 text-xs font-medium text-red-900">
                          {a}
                        </li>
                      ))}
                    </ul>
                  )}

                  <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
                      Status
                      <select
                        className={selectClass}
                        value={r.status}
                        onChange={(e) => void save(() => update({ jobId: r.jobId, status: e.target.value as ReqStatus }))}
                      >
                        {STATUSES.map((s) => (
                          <option key={s} value={s}>
                            {REQ_STATUS_LABEL[s]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
                      Owner
                      <select
                        className={selectClass}
                        value={r.ownerId ?? ""}
                        onChange={(e) =>
                          void save(() => update({ jobId: r.jobId, ownerId: (e.target.value || null) as Id<"users"> | null }))
                        }
                      >
                        <option value="" disabled>
                          Choose owner…
                        </option>
                        {recruiters?.map((p) => (
                          <option key={p._id} value={p._id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
                      {r.status === "on_hold" ? "Check again on" : "Next follow-up"}
                      <Input
                        type="date"
                        className="h-9"
                        value={r.followUpDate ?? ""}
                        onChange={(e) => void save(() => update({ jobId: r.jobId, followUpDate: e.target.value || null }))}
                      />
                    </label>
                  </div>

                  <p className="mt-3 text-xs text-muted-foreground">
                    {r.sent === 0
                      ? "No candidates sent yet"
                      : `Sent ${r.sent} · shortlisted ${r.shortlisted} · rejected ${r.rejected} · waiting ${r.waiting}`}
                    {" · "}updated {timeAgo(r.lastUpdatedAt)}
                    {r.ownerName ? ` · owner ${r.ownerName}` : ""}
                  </p>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}

// ===================== One requirement =====================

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

function ClientPicker({ jobId, clientId, save }: { jobId: Id<"jobs">; clientId: Id<"clients"> | null; save: (fn: () => Promise<unknown>) => Promise<boolean> }) {
  const clients = useQuery(api.tracker.listClients);
  const createClient = useMutation(api.tracker.createClient);
  const update = useMutation(api.tracker.updateTracking);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");

  if (adding) {
    return (
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save(async () => {
            const id = await createClient({ name });
            await update({ jobId, clientId: id });
          }).then((ok) => {
            if (ok) {
              setAdding(false);
              setName("");
            }
          });
        }}
      >
        <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Client company name" aria-label="New client name" />
        <Button type="submit" size="sm" disabled={name.trim().length < 2}>
          Add
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => setAdding(false)}>
          Cancel
        </Button>
      </form>
    );
  }
  return (
    <select
      className={selectClass}
      value={clientId ?? ""}
      aria-label="Client"
      onChange={(e) => {
        if (e.target.value === "__new") setAdding(true);
        else void save(() => update({ jobId, clientId: (e.target.value || null) as Id<"clients"> | null }));
      }}
    >
      <option value="">Client not set</option>
      {clients?.map((c) => (
        <option key={c._id} value={c._id}>
          {c.name}
        </option>
      ))}
      <option value="__new">+ Add a new client…</option>
    </select>
  );
}

// A client dropdown with "+ Add a new client…". Calls onChange with the
// chosen (or newly created) client's id, or "" for none.
export function ClientChooser({ id, value, onChange }: { id?: string; value: string; onChange: (clientId: string) => void }) {
  const clients = useQuery(api.tracker.listClients);
  const createClient = useMutation(api.tracker.createClient);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  if (adding) {
    const add = () => {
      setError(null);
      createClient({ name })
        .then((newId) => {
          onChange(newId);
          setAdding(false);
          setName("");
        })
        .catch((err) => setError(errorMessage(err, "Couldn't add the client.")));
    };
    return (
      <div>
        <div className="flex gap-2">
          <Input
            id={id}
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (name.trim().length >= 2) add();
              }
            }}
            placeholder="Client company name"
          />
          <Button type="button" size="sm" disabled={name.trim().length < 2} onClick={add}>
            Add
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => setAdding(false)}>
            Cancel
          </Button>
        </div>
        {error && <p className="mt-1 text-sm text-destructive">{error}</p>}
      </div>
    );
  }
  return (
    <select
      id={id}
      className={`${selectClass} w-full`}
      value={value}
      onChange={(e) => (e.target.value === "__new" ? setAdding(true) : onChange(e.target.value))}
    >
      <option value="">Choose client…</option>
      {clients?.map((c) => (
        <option key={c._id} value={c._id}>
          {c.name}
        </option>
      ))}
      <option value="__new">+ Add a new client…</option>
    </select>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      {children}
    </label>
  );
}

function LogCandidateDialog({ jobId, open, onOpenChange }: { jobId: Id<"jobs">; open: boolean; onOpenChange: (o: boolean) => void }) {
  const generateUploadUrl = useMutation(api.applications.generateUploadUrl);
  const logSubmission = useMutation(api.tracker.logSubmission);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [sentOn, setSentOn] = useState(localToday);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  function reset() {
    setName("");
    setEmail("");
    setPhone("");
    setFile(null);
    setError(null);
  }

  async function submit() {
    setError(null);
    setDone(null);
    if (!file) return setError("Attach the resume you sent.");
    if (file.size > 5 * 1024 * 1024) return setError("Resume must be under 5MB.");
    setBusy(true);
    try {
      const url = await generateUploadUrl();
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": file.type }, body: file });
      if (!res.ok) throw new Error("upload");
      const { storageId } = await res.json();
      const result = await logSubmission({ jobId, name, email, phone, resumeStorageId: storageId, submittedOn: sentOn });
      setDone(
        result.alreadyOnJob
          ? `${name} had already applied to this job — marked as sent (their own resume is kept).`
          : `${name} logged as sent.`,
      );
      reset();
    } catch (err) {
      setError(errorMessage(err, "Couldn't save — check the resume is a PDF or Word file and try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) {
          reset();
          setDone(null);
        }
        onOpenChange(o);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Log a candidate sent</DialogTitle>
          <DialogDescription>
            For someone you emailed to the client who didn't apply through the portal. They won't get any email from us.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label="Full name">
            <Input value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field label="Email">
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
          <Field label="Phone (optional)">
            <Input value={phone} onChange={(e) => setPhone(e.target.value)} />
          </Field>
          <Field label="Sent to client on">
            <Input type="date" value={sentOn} onChange={(e) => setSentOn(e.target.value)} required />
          </Field>
          <Field label="Resume you sent (PDF or Word, under 5MB)">
            <Input
              type="file"
              accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              required
            />
          </Field>
          {error && (
            <p role="alert" className="text-sm text-red-700">
              {error}
            </p>
          )}
          {done && (
            <p role="status" className="text-sm text-emerald-700">
              {done} You can log another.
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Close
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? "Saving..." : "Log candidate"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function TrackerJob({ jobId: rawId }: { jobId: string }) {
  const data = useQuery(api.tracker.detail, { jobId: rawId });
  const recruiters = useQuery(api.tracker.listRecruiters);
  const update = useMutation(api.tracker.updateTracking);
  const addNote = useMutation(api.tracker.addNote);
  const markSent = useMutation(api.tracker.markSent);
  const setResponse = useMutation(api.tracker.setResponse);
  const { save, banner } = useSaver();
  const [note, setNote] = useState("");
  const [logOpen, setLogOpen] = useState(false);
  const [pickApp, setPickApp] = useState("");
  const [pickDate, setPickDate] = useState(localToday);

  if (data === undefined) return <p className="mt-6 text-sm text-muted-foreground">Loading...</p>;
  if (data === null) {
    return (
      <div className="mt-10 text-center">
        <p className="text-sm text-muted-foreground">This requirement couldn't be found — it may have been deleted.</p>
        <Button variant="outline" className="mt-4" onClick={() => navigate("/recruiter/tracker")}>
          Back to tracker
        </Button>
      </div>
    );
  }
  const jobId = data.jobId;

  return (
    <div className="mt-6 flex flex-col gap-6">
      <div>
        <Link href="/recruiter/tracker" className="text-sm font-medium text-muted-foreground hover:text-foreground">
          &larr; Tracker
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-extrabold tracking-tight text-foreground">{data.title}</h1>
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${STATUS_TONE[data.status]}`}>
            {REQ_STATUS_LABEL[data.status]}
          </span>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          {data.clientName ?? "Client not set"} · {data.location} · posted {postedDate(data.postedAt)} · on the website:{" "}
          {data.websiteStatus} ·{" "}
          <Link href={`/recruiter/jobs/${jobId}`} className="font-medium text-primary hover:underline">
            All applicants for this job
          </Link>
        </p>
        {banner}
      </div>

      <Card title="Tracking">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Client">
            <ClientPicker jobId={jobId} clientId={data.clientId} save={save} />
          </Field>
          <Field label="Status">
            <select
              className={selectClass}
              value={data.status}
              onChange={(e) => void save(() => update({ jobId, status: e.target.value as ReqStatus }))}
            >
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {REQ_STATUS_LABEL[s]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Owner">
            <select
              className={selectClass}
              value={data.ownerId ?? ""}
              onChange={(e) => void save(() => update({ jobId, ownerId: (e.target.value || null) as Id<"users"> | null }))}
            >
              <option value="" disabled>
                          Choose owner…
                        </option>
              {recruiters?.map((p) => (
                <option key={p._id} value={p._id}>
                  {p.name}
                  {p.isMe ? " (me)" : ""}
                </option>
              ))}
            </select>
          </Field>
          <Field label={data.status === "on_hold" ? "Check again on" : "Next follow-up"}>
            <Input
              type="date"
              className="h-9"
              value={data.followUpDate ?? ""}
              onChange={(e) => void save(() => update({ jobId, followUpDate: e.target.value || null }))}
            />
          </Field>
          <Field label="Received from client on">
            <Input
              type="date"
              className="h-9"
              value={data.receivedOn ?? ""}
              onChange={(e) => void save(() => update({ jobId, receivedOn: e.target.value || null }))}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Positions">
              <Input
                type="number"
                min={1}
                className="h-9"
                defaultValue={data.positions ?? ""}
                key={data.positions ?? "none"}
                onBlur={(e) => {
                  const n = e.target.value === "" ? null : Number(e.target.value);
                  if (n !== data.positions) void save(() => update({ jobId, positions: n }));
                }}
              />
            </Field>
            <Field label="Priority">
              <select
                className={selectClass}
                value={data.priority}
                onChange={(e) => void save(() => update({ jobId, priority: e.target.value as "high" | "normal" }))}
              >
                <option value="normal">Normal</option>
                <option value="high">High</option>
              </select>
            </Field>
          </div>
        </div>
      </Card>

      <Card
        title={`Candidates sent to client (${data.submissions.length})`}
        action={
          <Button size="sm" onClick={() => setLogOpen(true)}>
            Log a candidate sent
          </Button>
        }
      >
        {data.submissions.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nobody sent yet.</p>
        ) : (
          <ul className="divide-y divide-border">
            {data.submissions.map((s) => (
              <li key={s.applicationId} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-[10rem] flex-1">
                  <Link href={`/recruiter/jobs/${jobId}/applications/${s.applicationId}`} className="font-medium text-foreground hover:underline">
                    {s.name}
                  </Link>
                  {s.hired && <span className="ml-2 rounded bg-emerald-100 px-1.5 py-0.5 text-xs font-semibold text-emerald-900">Hired</span>}
                  <p className="text-xs text-muted-foreground">
                    {s.email}
                    {s.addedByRecruiter ? " · added by recruiter" : ""}
                  </p>
                </div>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  Sent on
                  <Input
                    type="date"
                    className="h-8 w-auto"
                    value={s.submittedOn ?? ""}
                    onChange={(e) => {
                      if (e.target.value) void save(() => markSent({ applicationId: s.applicationId, submittedOn: e.target.value }));
                    }}
                  />
                </label>
                {s.viaLink ? (
                  <span className="text-xs font-medium text-foreground">
                    Client: {s.response === "shortlisted" ? "Shortlisted" : "Rejected"} (via review link)
                  </span>
                ) : (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    Client
                    <select
                      className="h-8 rounded-md border border-input bg-background px-2 text-sm"
                      value={s.response ?? ""}
                      onChange={(e) =>
                        void save(() =>
                          setResponse({
                            applicationId: s.applicationId,
                            response: (e.target.value || null) as "shortlisted" | "rejected" | null,
                          }),
                        )
                      }
                    >
                      <option value="">Waiting</option>
                      <option value="shortlisted">Shortlisted</option>
                      <option value="rejected">Rejected</option>
                    </select>
                  </label>
                )}
                {!s.viaLink && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      if (confirm(`Remove ${s.name} from candidates sent? Their application stays.`))
                        void save(() => markSent({ applicationId: s.applicationId, submittedOn: null }));
                    }}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}

        {data.notSent.length > 0 && (
          <form
            className="mt-4 flex flex-wrap items-end gap-2 border-t border-border pt-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (pickApp)
                void save(() => markSent({ applicationId: pickApp as Id<"applications">, submittedOn: pickDate })).then((ok) => ok && setPickApp(""));
            }}
          >
            <Field label="Mark an applicant as sent">
              <select className={selectClass} value={pickApp} onChange={(e) => setPickApp(e.target.value)}>
                <option value="">Choose an applicant…</option>
                {data.notSent.map((a) => (
                  <option key={a.applicationId} value={a.applicationId}>
                    {a.name} ({STAGE_LABEL[a.stage] ?? a.stage})
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Sent on">
              <Input type="date" className="h-9" value={pickDate} onChange={(e) => setPickDate(e.target.value)} />
            </Field>
            <Button type="submit" variant="outline" disabled={!pickApp}>
              Mark sent
            </Button>
          </form>
        )}
      </Card>

      <Card title="Activity">
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save(() => addNote({ jobId, text: note })).then((ok) => ok && setNote(""));
          }}
        >
          <textarea
            className="min-h-[4rem] rounded-md border border-input bg-background px-3 py-2 text-sm"
            placeholder="Add a note — e.g. “Called client, they want 2 more profiles by Friday”"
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
              <li key={a._id} className="border-l-2 border-border pl-3">
                <p className={`whitespace-pre-wrap text-sm ${a.kind === "note" ? "text-foreground" : "text-muted-foreground"}`}>{a.text}</p>
                <p className="text-xs text-muted-foreground">
                  {a.who} · {new Date(a.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                </p>
              </li>
            ))}
          </ol>
        )}
      </Card>

      <LogCandidateDialog jobId={jobId} open={logOpen} onOpenChange={setLogOpen} />
    </div>
  );
}

// Small box for the dashboard: how many requirements need attention.
export function TrackerDashboardCard() {
  const [today] = useState(localToday);
  const rows = useQuery(api.tracker.board, { today });
  if (!rows) return null;
  const open = rows.filter((r) => !DONE.includes(r.status)).length;
  const attention = rows.filter((r) => r.attention.length > 0).length;
  return (
    <Link
      href={attention > 0 ? "/recruiter/tracker?view=attention" : "/recruiter/tracker"}
      className={`flex items-center justify-between gap-3 rounded-lg border p-4 text-sm shadow-sm transition ${
        attention > 0 ? "border-red-300 bg-red-50 hover:border-red-500" : "border-border bg-card hover:border-primary/30"
      }`}
    >
      <span>
        <span className="font-bold text-foreground">Requirements:</span> {open} open
        {attention > 0 ? (
          <>
            {" · "}
            <span className="font-semibold text-red-900">{attention} need attention</span>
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
