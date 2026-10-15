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
    const parts = nameParts(name);
    if (parts.length < 2) continue;
    // Full name in order, then first + last (middle names often dropped or initialled, e.g. "Rahul K. Sharma").
    const variants = [parts, [parts[0], parts[parts.length - 1]], [parts[parts.length - 1], parts[0]]];
    for (const v of variants) {
      const key = v.join(" ").toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      // Words may be separated by spaces, commas or an initial ("Sharma, Rahul", "Rahul K. Sharma").
      const between = String.raw`(?:[\s,]+(?:\p{L}\.?\s+)?)`;
      patterns.push(new RegExp(String.raw`(?<![\p{L}])` + v.map(escape).join(between) + String.raw`(?![\p{L}])`, "giu"));
    }
  }
  // "Name: Rahul Sharma" / "Name - Rahul" (often in the declaration): replace whatever follows the label.
  const nameLabel = /(\b(?:full\s+)?name\s*[:\-–]\s*)([\p{L}][\p{L}\p{M}'. ]{1,60})/giu;
  return (text: string) => {
    let out = text;
    for (const re of patterns) out = out.replace(re, initials);
    out = out.replace(nameLabel, (_m, label: string) => `${label}${initials}`);
    return out;
  };
}
