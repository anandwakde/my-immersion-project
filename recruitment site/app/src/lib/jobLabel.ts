// Recruiter-side job naming: "Title — Client · 1 Dec 2026", so repeat
// vacancies (same title for another client, or posted again later) can be
// told apart in lists and pickers.

export function postedDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export function jobLabel(job: { title: string; clientName?: string | null; _creationTime: number }): string {
  return `${job.title}${job.clientName ? ` — ${job.clientName}` : ""} · ${postedDate(job._creationTime)}`;
}
