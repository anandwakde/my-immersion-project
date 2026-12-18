// Turns the files people actually have — Excel, Word, CSV, or a table copied
// to the clipboard — into plain rows of cells. Everything runs in the browser;
// the file never leaves the computer until the user presses Import.

export type Table = string[][];

const clean = (s: string) => s.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
const nonEmpty = (t: Table) => t.filter((r) => r.some((c) => c.trim() !== ""));

// Reads CSV text: handles quoted cells with commas, quotes and line breaks.
// `sep` is "," for CSV and "\t" for tab-separated text (what Excel/Word copy).
export function parseDelimited(text: string, sep = ","): Table {
  const rows: Table = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return nonEmpty(rows);
}

// Plain text of unknown shape: tabs win (copied from Excel/Word), then
// semicolons (European Excel CSV), then commas.
export function parseText(text: string): Table {
  const firstLine = text.replace(/^\uFEFF/, "").split(/\r?\n/).find((l) => l.trim()) ?? "";
  if (firstLine.includes("\t")) return parseDelimited(text, "\t");
  if (firstLine.split(";").length > firstLine.split(",").length) return parseDelimited(text, ";");
  return parseDelimited(text, ",");
}

// All <table>s in an HTML snippet (what the clipboard holds when you copy a
// table out of Word, Excel, Outlook or Google Sheets).
export function tablesFromHtml(html: string): Table[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return Array.from(doc.querySelectorAll("table"))
    .map((t) =>
      nonEmpty(
        Array.from(t.querySelectorAll("tr"))
          .filter((tr) => tr.closest("table") === t)
          .map((tr) => Array.from(tr.children).filter((c) => c.tagName === "TD" || c.tagName === "TH").map((c) => clean(c.textContent ?? ""))),
      ),
    )
    .filter((t) => t.length > 0);
}

function xml(text: string) {
  return new DOMParser().parseFromString(text, "application/xml");
}
// Namespace-agnostic lookup: Office files prefix every tag (w:tbl, x:row…).
function byName(root: Element | Document, local: string): Element[] {
  return Array.from(root.getElementsByTagNameNS("*", local));
}
function childrenNamed(el: Element, local: string): Element[] {
  return Array.from(el.childNodes).filter((c): c is Element => c.nodeType === 1 && (c as Element).localName === local);
}

function insideTable(el: Element) {
  for (let n = el.parentNode; n; n = n.parentNode) if ((n as Element).localName === "tbl") return true;
  return false;
}

// Every table in a Word .docx file.
async function tablesFromDocx(buf: ArrayBuffer): Promise<Table[]> {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(buf);
  const body = await zip.file("word/document.xml")?.async("text");
  if (!body) throw new Error("This doesn't look like a Word file.");
  const doc = xml(body);
  return byName(doc, "tbl")
    .filter((tbl) => !insideTable(tbl)) // skip tables nested inside cells
    .map((tbl) =>
      nonEmpty(
        childrenNamed(tbl, "tr").map((tr) =>
          childrenNamed(tr, "tc").flatMap((tc) => {
            const text = clean(
              byName(tc, "p")
                .map((p) => byName(p, "t").map((t) => t.textContent ?? "").join(""))
                .join(" "),
            );
            // A cell merged across several columns still counts as that many columns.
            const span = Number(byName(tc, "gridSpan")[0]?.getAttribute("w:val") ?? 1) || 1;
            return [text, ...Array<string>(span - 1).fill("")];
          }),
        ),
      ),
    )
    .filter((t) => t.length > 0);
}

// Column letters → number: A=0, B=1, … AA=26.
function colIndex(ref: string) {
  const letters = ref.replace(/\d+/g, "");
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// The first (visible) sheet of an Excel .xlsx file. Dates come out as
// Excel's day numbers (e.g. 46358); the importer turns those into dates.
async function tablesFromXlsx(buf: ArrayBuffer): Promise<Table[]> {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(buf);
  const wbText = await zip.file("xl/workbook.xml")?.async("text");
  if (!wbText) throw new Error("This doesn't look like an Excel file.");
  const shared: string[] = [];
  const sst = await zip.file("xl/sharedStrings.xml")?.async("text");
  if (sst) for (const si of byName(xml(sst), "si")) shared.push(byName(si, "t").map((t) => t.textContent ?? "").join(""));

  // Work out the file path of each sheet, in workbook order.
  const relsText = (await zip.file("xl/_rels/workbook.xml.rels")?.async("text")) ?? "";
  const target: Record<string, string> = {};
  for (const r of byName(xml(relsText), "Relationship")) target[r.getAttribute("Id") ?? ""] = r.getAttribute("Target") ?? "";
  const sheets = byName(xml(wbText), "sheet")
    .filter((s) => s.getAttribute("state") !== "hidden")
    .map((s) => {
      const rid = s.getAttribute("r:id") ?? s.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") ?? "";
      const t = target[rid] ?? "";
      return t.startsWith("/") ? t.slice(1) : `xl/${t.replace(/^\.\//, "")}`;
    });

  const out: Table[] = [];
  for (const path of sheets) {
    const text = await zip.file(path)?.async("text");
    if (!text) continue;
    const rows: Table = [];
    for (const row of byName(xml(text), "row")) {
      const cells: string[] = [];
      let next = 0;
      for (const c of childrenNamed(row, "c")) {
        const ref = c.getAttribute("r");
        const idx = ref ? colIndex(ref) : next;
        next = idx + 1;
        const type = c.getAttribute("t");
        const v = childrenNamed(c, "v")[0]?.textContent ?? "";
        let val: string;
        if (type === "s") val = shared[Number(v)] ?? "";
        else if (type === "inlineStr") val = byName(c, "t").map((t) => t.textContent ?? "").join("");
        else if (type === "b") val = v === "1" ? "TRUE" : "FALSE";
        else val = v;
        while (cells.length < idx) cells.push("");
        cells[idx] = clean(val);
      }
      rows.push(cells);
    }
    const t = nonEmpty(rows);
    if (t.length > 0) out.push(t);
  }
  return out;
}

// Reads any supported file and returns every table found in it.
export async function readTables(file: File): Promise<Table[]> {
  const name = file.name.toLowerCase();
  if (name.endsWith(".docx")) return tablesFromDocx(await file.arrayBuffer());
  if (name.endsWith(".xlsx") || name.endsWith(".xlsm")) return tablesFromXlsx(await file.arrayBuffer());
  if (name.endsWith(".doc") || name.endsWith(".xls")) {
    throw new Error(
      "That's the old Office format. Open it and use File → Save As → choose .docx (Word) or .xlsx (Excel), or copy the table and paste it below.",
    );
  }
  if (name.endsWith(".html") || name.endsWith(".htm")) return tablesFromHtml(await file.text());
  return [parseText(await file.text())];
}
