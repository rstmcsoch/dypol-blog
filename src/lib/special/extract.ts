/**
 * t173: bounded text extraction for research files (cloud files, uploads).
 * Supports TXT, MD, CSV, DOCX, XLSX, PPTX (zip + XML) and simple text PDFs.
 * Pure Web APIs only (DecompressionStream), so it runs in Workers and Node.
 *
 * Limits: input <= MAX_EXTRACT_BYTES, each inflated zip entry <= 20 MB,
 * output text <= maxChars. Extracted text is untrusted content: callers wrap
 * it before handing it to an AI (see research.ts untrusted()).
 */

export const MAX_EXTRACT_BYTES = 15_000_000;
const MAX_ENTRY_BYTES = 20_000_000;
const MAX_TOTAL_INFLATE_BYTES = 25_000_000;
const MAX_PDF_STREAMS = 200;
const MAX_SHARED_STRINGS = 100_000;

type InflateBudget = { remaining: number };

export type ExtractKind = "txt" | "md" | "csv" | "docx" | "xlsx" | "pptx" | "pdf";
export class ExtractError extends Error {}

export function kindOf(name: string, mime = ""): ExtractKind | null {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (["txt", "md", "csv", "docx", "xlsx", "pptx", "pdf"].includes(ext)) return ext as ExtractKind;
  if (ext === "markdown") return "md";
  if (mime === "text/plain") return "txt";
  if (mime === "text/markdown") return "md";
  if (mime === "text/csv") return "csv";
  if (mime === "application/pdf") return "pdf";
  if (mime.includes("wordprocessingml")) return "docx";
  if (mime.includes("spreadsheetml")) return "xlsx";
  if (mime.includes("presentationml")) return "pptx";
  return null;
}

async function inflateRaw(data: Uint8Array, limit = MAX_ENTRY_BYTES, budget?: InflateBudget): Promise<Uint8Array> {
  const cap = budget ? Math.min(limit, budget.remaining) : limit;
  if (cap <= 0) throw new ExtractError("The decompressed file exceeds the safety limit.");
  const out = await streamThrough(data, new DecompressionStream("deflate-raw"), cap);
  if (budget) budget.remaining -= out.byteLength;
  return out;
}
async function inflateZlib(data: Uint8Array, limit = MAX_ENTRY_BYTES, budget?: InflateBudget): Promise<Uint8Array> {
  const cap = budget ? Math.min(limit, budget.remaining) : limit;
  if (cap <= 0) throw new ExtractError("The decompressed file exceeds the safety limit.");
  const out = await streamThrough(data, new DecompressionStream("deflate"), cap);
  if (budget) budget.remaining -= out.byteLength;
  return out;
}
async function streamThrough(data: Uint8Array, ds: DecompressionStream, limit: number): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(ds);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let r: ReadableStreamReadResult<Uint8Array>;
    try {
      r = await reader.read();
    } catch {
      break; // truncated / corrupt stream: keep what was inflated
    }
    if (r.done) break;
    size += r.value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new ExtractError("A compressed part of the file is too large to read.");
    }
    chunks.push(r.value);
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}

/** Minimal zip reader (central directory, stored + deflate). Returns name -> lazy reader. */
export function zipEntries(bytes: Uint8Array, budget?: InflateBudget): Map<string, () => Promise<Uint8Array>> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66_000); i -= 1) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ExtractError("Not a valid Office file (zip directory missing).");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map<string, () => Promise<Uint8Array>>();
  const dec = new TextDecoder();
  const ranges: Array<[number, number]> = [];
  const inflateBudget = budget ?? { remaining: MAX_TOTAL_INFLATE_BYTES };
  for (let n = 0; n < count && p + 46 <= bytes.length; n += 1) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    if (p + 46 + nameLen > bytes.length) break;
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (local + 30 > bytes.length || dv.getUint32(local, true) !== 0x04034b50) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const end = start + csize;
    if (start < local || end > bytes.length) throw new ExtractError("Corrupt zip entry.");
    ranges.push([local, end]);
    out.set(name, async () => {
      const data = bytes.subarray(start, end);
      if (method === 0) {
        if (data.byteLength > inflateBudget.remaining) throw new ExtractError("The decompressed file exceeds the safety limit.");
        inflateBudget.remaining -= data.byteLength;
        return data;
      }
      if (method === 8) return inflateRaw(data, MAX_ENTRY_BYTES, inflateBudget);
      throw new ExtractError("Unsupported compression in file.");
    });
  }
  // Reject overlapping local-header/payload ranges (zip bomb alias trick).
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i][0] < ranges[i - 1][1]) throw new ExtractError("Corrupt zip archive (overlapping entries).");
  }
  return out;
}

function safeCodePoint(code: number, fallback: string): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return fallback;
  return String.fromCodePoint(code);
}

export function decodeXmlText(s: string): string {
  return s
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, d) => safeCodePoint(Number(d), m))
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => safeCodePoint(parseInt(h, 16), m))
    .replace(/&amp;/g, "&");
}

async function docxText(bytes: Uint8Array): Promise<string> {
  const z = zipEntries(bytes, { remaining: MAX_TOTAL_INFLATE_BYTES });
  const doc = z.get("word/document.xml");
  if (!doc) throw new ExtractError("DOCX without word/document.xml.");
  const xml = new TextDecoder().decode(await doc());
  return xml
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<w:br\/>/g, "\n")
    .replace(/<(?!\/?w:t[\s>])[^>]+>/g, "")
    .replace(/<\/?w:t[^>]*>/g, "")
    .split("\n").map((l) => decodeXmlText(l).trim()).filter(Boolean).join("\n");
}

async function pptxText(bytes: Uint8Array, maxChars = 400_000): Promise<string> {
  const z = zipEntries(bytes, { remaining: MAX_TOTAL_INFLATE_BYTES });
  const slides = [...z.keys()].filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k)).sort((a, b) => Number(a.match(/\d+/g)?.pop()) - Number(b.match(/\d+/g)?.pop()));
  const out: string[] = [];
  let total = 0;
  for (const [i, k] of slides.slice(0, 300).entries()) {
    if (total >= maxChars) break;
    const xml = new TextDecoder().decode(await (z.get(k) as () => Promise<Uint8Array>)());
    const texts = [...xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => decodeXmlText(m[1]));
    const line = `[Slide ${i + 1}] ${texts.join(" ").replace(/\s+/g, " ").trim()}`;
    out.push(line);
    total += line.length + 1;
  }
  return out.join("\n");
}

const MAX_XLSX_COLS = 512;

/** Linear single-pass XML element scanner for simple non-nested tags (avoids O(n^2) regex backtracking). */
function forEachXmlElement(
  xml: string,
  tag: string,
  visit: (attrs: string, inner: string) => boolean | void,
): void {
  const openToken = `<${tag}`;
  const closeToken = `</${tag}>`;
  const tagLen = openToken.length;
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf(openToken, pos);
    if (start < 0) break;
    const afterName = xml.charCodeAt(start + tagLen);
    // Must be whitespace, '>', or '/' (so <c> does not match <col>).
    if (afterName !== 32 && afterName !== 9 && afterName !== 10 && afterName !== 13 && afterName !== 62 && afterName !== 47) {
      pos = start + tagLen;
      continue;
    }
    const gt = xml.indexOf(">", start + tagLen);
    if (gt < 0) break;
    if (xml.charCodeAt(gt - 1) === 47) {
      const attrs = xml.slice(start + tagLen, gt - 1);
      pos = gt + 1;
      if (visit(attrs, "") === false) break;
      continue;
    }
    const close = xml.indexOf(closeToken, gt + 1);
    if (close < 0) break;
    const attrs = xml.slice(start + tagLen, gt);
    const inner = xml.slice(gt + 1, close);
    pos = close + closeToken.length;
    if (visit(attrs, inner) === false) break;
  }
}

/** XLSX -> rows of the first sheets (shared strings resolved). */
export async function xlsxRows(bytes: Uint8Array, maxRows = 5000): Promise<{ sheet: string; rows: string[][] }[]> {
  const z = zipEntries(bytes, { remaining: MAX_TOTAL_INFLATE_BYTES });
  const dec = new TextDecoder();
  const shared: string[] = [];
  const ss = z.get("xl/sharedStrings.xml");
  if (ss) {
    const xml = dec.decode(await ss());
    forEachXmlElement(xml, "si", (_attrs, inner) => {
      if (shared.length >= MAX_SHARED_STRINGS) return false;
      const parts: string[] = [];
      forEachXmlElement(inner, "t", (_ta, tv) => { parts.push(tv); });
      shared.push(decodeXmlText(parts.join("")));
    });
  }
  const sheets = [...z.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort();
  const out: { sheet: string; rows: string[][] }[] = [];
  for (const k of sheets.slice(0, 5)) {
    const xml = dec.decode(await (z.get(k) as () => Promise<Uint8Array>)());
    const rows: string[][] = [];
    forEachXmlElement(xml, "row", (_ra, rowInner) => {
      if (rows.length >= maxRows) return false;
      const cells: string[] = [];
      forEachXmlElement(rowInner, "c", (attrs, cellInner) => {
        const ref = /r="([A-Z]+)\d+"/.exec(attrs)?.[1] ?? "";
        const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
        if (col < 0 || col >= MAX_XLSX_COLS) return;
        const v = /<v>([^<]*)<\/v>/.exec(cellInner)?.[1] ?? /<t[^>]*>([^<]*)<\/t>/.exec(cellInner)?.[1] ?? "";
        const value = /t="s"/.test(attrs) ? (shared[Number(v)] ?? "") : decodeXmlText(v);
        while (cells.length < col) cells.push("");
        cells[col] = value;
      });
      rows.push(cells);
    });
    out.push({ sheet: k.replace(/^.*\//, "").replace(/\.xml$/, ""), rows });
  }
  return out;
}

/** RFC 4180 CSV (quotes, escaped quotes, CRLF). Also accepts ; or tab when the header has no commas. */
export function parseCsv(textValue: string, maxRows = 20_000): string[][] {
  const first = textValue.split(/\r?\n/, 1)[0] ?? "";
  const sep = first.includes(",") ? "," : first.includes(";") ? ";" : first.includes("\t") ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < textValue.length; i += 1) {
    const ch = textValue[i];
    if (quoted) {
      if (ch === '"' && textValue[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cell += ch;
      continue;
    }
    if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && textValue[i + 1] === "\n") i += 1;
      row.push(cell); cell = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      if (rows.length >= maxRows) return rows;
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

function latin1(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
}

function decodePdfStringLiteral(raw: string): string {
  return raw.replace(/\\([nrtbf()\\]|\d{1,3})/g, (_, e: string) =>
    /^\d/.test(e)
      ? String.fromCharCode(parseInt(e, 8))
      : ({ n: "\n", r: "", t: "\t", b: "", f: "", "(": "(", ")": ")", "\\": "\\" } as Record<string, string>)[e] ?? e,
  );
}

/** Linear O(n) scanner for PDF Tj / ' / TJ strings and line-break operators (avoids regex ReDoS). */
function scanPdfContentOperators(content: string): string[] {
  const texts: string[] = [];
  const len = content.length;
  const skipWs = (idx: number) => {
    while (idx < len && content.charCodeAt(idx) <= 32) idx += 1;
    return idx;
  };
  const readParen = (start: number): [string, number] | null => {
    let i = start + 1;
    let out = "";
    let depth = 1;
    while (i < len) {
      const ch = content[i];
      if (ch === "\\" && i + 1 < len) {
        out += ch + content[i + 1];
        i += 2;
        continue;
      }
      if (ch === "(") { depth += 1; out += ch; i += 1; continue; }
      if (ch === ")") {
        depth -= 1;
        if (depth === 0) return [out, i + 1];
        out += ch;
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
    }
    return null;
  };

  let i = 0;
  while (i < len) {
    const ch = content[i];
    if (ch === "(") {
      const parsed = readParen(i);
      if (!parsed) break;
      const [lit, next] = parsed;
      const opIdx = skipWs(next);
      if (content[opIdx] === "'" || (content[opIdx] === "T" && content[opIdx + 1] === "j")) {
        texts.push(decodePdfStringLiteral(lit));
        i = opIdx + (content[opIdx] === "'" ? 1 : 2);
      } else {
        i = next;
      }
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      const pieces: string[] = [];
      let closed = false;
      while (j < len) {
        const c = content[j];
        if (c === "(") {
          const parsed = readParen(j);
          if (!parsed) { j = len; break; }
          pieces.push(decodePdfStringLiteral(parsed[0]));
          j = parsed[1];
          continue;
        }
        if (c === "]") { closed = true; j += 1; break; }
        j += 1;
      }
      if (!closed) break;
      const opIdx = skipWs(j);
      if (content[opIdx] === "T" && content[opIdx + 1] === "J") {
        texts.push(pieces.join(""));
        i = opIdx + 2;
      } else {
        i = j;
      }
      continue;
    }
    if ((ch === "T" && (content[i + 1] === "*" || content[i + 1] === "d" || content[i + 1] === "D")) || (ch === "E" && content[i + 1] === "T")) {
      const prev = i === 0 ? 32 : content.charCodeAt(i - 1);
      const after = i + 2 >= len ? 32 : content.charCodeAt(i + 2);
      const isWord = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
      if (!isWord(prev) && !isWord(after)) {
        texts.push("\n");
        i += 2;
        continue;
      }
    }
    i += 1;
  }
  return texts;
}

/** Text from simple PDFs: FlateDecode content streams, Tj / TJ / ' operators. Scanned PDFs yield nothing. */
async function pdfText(bytes: Uint8Array, maxChars: number): Promise<string> {
  const raw = latin1(bytes);
  const out: string[] = [];
  let total = 0;
  let streams = 0;
  const budget: InflateBudget = { remaining: MAX_TOTAL_INFLATE_BYTES };
  const re = /<<([^]{0,4096}?)>>\s*stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) && total < maxChars && streams < MAX_PDF_STREAMS) {
    streams += 1;
    const start = m.index + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    const dict = m[1];
    let data = bytes.subarray(start, end);
    if (/\/FlateDecode/.test(dict)) {
      if (budget.remaining <= 0) break;
      try { data = await inflateZlib(data, 5_000_000, budget); } catch { continue; }
    } else if (/\/Filter/.test(dict)) continue;
    const content = latin1(data);
    if (!content.includes("Tj") && !content.includes("TJ") && !content.includes("'")) continue;
    const texts = scanPdfContentOperators(content);
    const chunk = texts.join("").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
    if (chunk) { out.push(chunk); total += chunk.length; }
  }
  return out.join("\n");
}

export type Extracted = { kind: ExtractKind; text: string; truncated: boolean; chars: number };

export async function extractText(bytes: Uint8Array, name: string, mime = "", maxChars = 200_000): Promise<Extracted> {
  if (bytes.byteLength > MAX_EXTRACT_BYTES) throw new ExtractError(`File is larger than ${Math.round(MAX_EXTRACT_BYTES / 1e6)} MB; pick a smaller file.`);
  const kind = kindOf(name, mime);
  if (!kind) throw new ExtractError("Unsupported file type. Readable: PDF, DOCX, TXT, MD, XLSX, CSV, PPTX.");
  let textValue: string;
  if (kind === "txt" || kind === "md" || kind === "csv") textValue = new TextDecoder().decode(bytes);
  else if (kind === "docx") textValue = await docxText(bytes);
  else if (kind === "pptx") textValue = await pptxText(bytes, maxChars);
  else if (kind === "xlsx") textValue = (await xlsxRows(bytes, 2000)).map((s) => `[${s.sheet}]\n${s.rows.map((r) => r.join("\t")).join("\n")}`).join("\n\n");
  else textValue = await pdfText(bytes, maxChars);
  // eslint-disable-next-line no-control-regex
  textValue = textValue.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  const truncated = textValue.length > maxChars;
  return { kind, text: truncated ? textValue.slice(0, maxChars) : textValue, truncated, chars: Math.min(textValue.length, maxChars) };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

/** Splits text into ~size-char chunks on paragraph boundaries and returns the ones that best match the query. */
export function relevantChunks(textValue: string, query: string, opts: { size?: number; max?: number } = {}): { index: number; text: string; score: number }[] {
  const size = opts.size ?? 1200;
  const max = opts.max ?? 6;
  const paras = textValue.split(/\n{1,}/);
  const chunks: string[] = [];
  let cur = "";
  for (const p of paras) {
    if ((cur + "\n" + p).length > size && cur) { chunks.push(cur); cur = ""; }
    cur = cur ? `${cur}\n${p}` : p;
    while (cur.length > size * 1.5) { chunks.push(cur.slice(0, size)); cur = cur.slice(size); }
  }
  if (cur.trim()) chunks.push(cur);
  const terms = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 2);
  const scored = chunks.map((c, index) => {
    const low = c.toLowerCase();
    const score = terms.length ? terms.reduce((s, t) => s + countOccurrences(low, t), 0) : chunks.length - index;
    return { index, text: c, score };
  });
  return scored.filter((c) => !terms.length || c.score > 0).sort((a, b) => b.score - a.score || a.index - b.index).slice(0, max).sort((a, b) => a.index - b.index);
}
