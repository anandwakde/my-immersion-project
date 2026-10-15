// Netlink-format resumes identify the candidate only by initials. The converter copies the resume's own
// sections word for word, so a "Declaration ... (Full Name)" or "Name: Full Name" line would leak the name.
// This replaces the candidate's name with their initials everywhere in the converted text.

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function nameParts(name: string): string[] {
  return name
    .replace(/[^\p{L}\p{M}'.\- ]+/gu, " ")
    .split(/\s+/)
    .map((p) => p.replace(/^[.'-]+|[.'-]+$/g, ""))
    .filter((p) => p.length > 1);
}

export function makeNameRedactor(names: string[], initials: string): (text: string) => string {
  const patterns: RegExp[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const parts = nameParts(name).slice(0, 5);
    if (parts.length < 2) continue;
    // Every way the name is commonly written: each part in full, as an initial ("K.", "K"), or left out,
    // in the original order or surname-first. At least two parts must be in full so ordinary words never match.
    for (const order of [parts, [parts[parts.length - 1], ...parts.slice(0, -1)]]) {
      const choices = (i: number): string[][] => {
        if (i === order.length) return [[]];
        const rest = choices(i + 1);
        const p = order[i];
        return [
          ...rest.map((r) => [`F:${p}`, ...r]),
          ...rest.map((r) => [`I:${p[0]}`, ...r]),
          ...rest.map((r) => r),
        ];
      };
      const surname = parts[parts.length - 1];
      for (const combo of choices(0)) {
        const full = combo.filter((c) => c.startsWith("F:"));
        const initialsOnly = combo.filter((c) => c.startsWith("I:"));
        // Two full words, or initials followed by the full surname ("R.K. Sharma", "K. Reddy").
        const initialsThenSurname =
          full.length === 1 && full[0] === `F:${surname}` && combo[combo.length - 1] === full[0] && initialsOnly.length >= 1;
        if (full.length < 2 && !initialsThenSurname) continue;
        const key = combo.join(" ").toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const tokens = combo.map((c) => (c.startsWith("F:") ? escape(c.slice(2)) : escape(c.slice(2)) + String.raw`\.?`));
        // Words may be separated by spaces, dots or commas, or nothing after an initial ("K.KISHORE").
        // An initial left dangling after the name ("Kishore Reddy K") is swallowed too.
        const trailing = String.raw`(?:[\s.,]+[${parts.map((x) => escape(x[0])).join("")}]\.?(?![\p{L}]))?`;
        patterns.push(new RegExp(String.raw`(?<![\p{L}])` + tokens.join(String.raw`[\s.,]*`) + trailing + String.raw`(?![\p{L}])`, "giu"));
      }
    }
  }
  // Longest patterns first, so "Kakera Kishore Reddy" is replaced whole rather than piece by piece.
  patterns.sort((a, b) => b.source.length - a.source.length);
  // "Name: Rahul Sharma" / "Name - Rahul" (often in the declaration): replace whatever follows the label.
  const nameLabel = /(\b(?:full\s+)?name\s*[:\-–]\s*)([\p{L}][\p{L}\p{M}'. ]{1,60})/giu;
  return (text: string) => {
    let out = text;
    for (const re of patterns) out = out.replace(re, initials);
    out = out.replace(nameLabel, (_m, label: string) => `${label}${initials}`);
    return out;
  };
}
