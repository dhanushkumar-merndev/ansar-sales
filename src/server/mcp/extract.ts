import "server-only";

// What ChatGPT gets when it opens a project file: the text of a PDF, Excel/CSV or Word file, or a photo
// as an image. Everything else (drawings, videos, archives) gets only its details and a link.

export const MAX_READ_BYTES = 25 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT_CHARS = 100_000;
const MAX_PDF_PAGES = 300;
const MAX_SHEET_ROWS = 2_000;

export type FileContent =
  | { kind: "text"; text: string; truncated: boolean; pages?: number }
  | { kind: "image"; data: string; mimeType: string }
  | { kind: "none"; reason: string };

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

type Reader = "pdf" | "xlsx" | "csv" | "docx" | "image" | null;

/** Which reader handles a file, from its extension (as stored) and mime type. */
export function readerFor(name: string, mime: string): Reader {
  const ext = (name.match(/\.([A-Za-z0-9]{2,5})$/)?.[1] ?? "").toLowerCase();
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (ext === "xlsx" || mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return "xlsx";
  if (ext === "csv" || mime === "text/csv") return "csv";
  if (ext === "docx" || mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (IMAGE_TYPES.has(mime) || ["jpg", "jpeg", "png", "webp"].includes(ext)) return "image";
  return null;
}

/** Whether reading is worth downloading the bytes at all. */
export function canRead(name: string, mime: string, size: number) {
  const reader = readerFor(name, mime);
  if (!reader) return { ok: false as const, reason: "This file type can't be read here (only PDF, Excel/CSV, Word and JPG/PNG/WEBP photos). Use the link to open it." };
  if (reader === "image" && size > MAX_IMAGE_BYTES) return { ok: false as const, reason: "The photo is larger than 5 MB. Use the link to open it." };
  if (size > MAX_READ_BYTES) return { ok: false as const, reason: "The file is larger than 25 MB. Use the link to open it." };
  return { ok: true as const, reader };
}

function cut(text: string): { text: string; truncated: boolean } {
  const clean = text.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (clean.length <= MAX_TEXT_CHARS) return { text: clean, truncated: false };
  return { text: `${clean.slice(0, MAX_TEXT_CHARS)}\n\n[Cut here: the file is longer than ${MAX_TEXT_CHARS.toLocaleString("en-IN")} characters.]`, truncated: true };
}

async function readPdf(bytes: Uint8Array): Promise<FileContent> {
  // The Node build, with the worker run in this thread (no worker file to load).
  const g = globalThis as { pdfjsWorker?: unknown };
  // @ts-expect-error: the worker module ships no types; it only has to be loaded.
  if (!g.pdfjsWorker) g.pdfjsWorker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: bytes, disableFontFace: true, verbosity: 0 });
  const doc = await task.promise;
  try {
    const parts: string[] = [];
    let length = 0;
    const pages = Math.min(doc.numPages, MAX_PDF_PAGES);
    for (let i = 1; i <= pages && length <= MAX_TEXT_CHARS; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let line = "";
      const lines: string[] = [];
      for (const item of content.items) {
        if (!("str" in item)) continue;
        line += item.str;
        if (item.hasEOL) { lines.push(line); line = ""; } else if (item.str && !line.endsWith(" ")) line += " ";
      }
      if (line) lines.push(line);
      const text = `--- Page ${i} ---\n${lines.join("\n")}`;
      parts.push(text);
      length += text.length;
      page.cleanup();
    }
    const body = parts.join("\n\n");
    if (!body.replace(/--- Page \d+ ---/g, "").trim()) {
      return { kind: "none", reason: "This PDF has no text layer (a scan or drawing). Use the link to view it." };
    }
    const r = cut(body + (doc.numPages > pages ? `\n\n[Only the first ${pages} of ${doc.numPages} pages were read.]` : ""));
    return { kind: "text", ...r, truncated: r.truncated || doc.numPages > pages, pages: doc.numPages };
  } finally {
    await task.destroy();
  }
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    const o = v as { result?: unknown; text?: unknown; richText?: { text: string }[]; hyperlink?: string; error?: string };
    if (o.result !== undefined) return cellText(o.result);
    if (Array.isArray(o.richText)) return o.richText.map((r) => r.text).join("");
    if (o.text !== undefined) return cellText(o.text);
    if (o.error) return o.error;
    return "";
  }
  return String(v);
}

async function readXlsx(bytes: Uint8Array): Promise<FileContent> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(bytes) as unknown as ArrayBuffer);
  const parts: string[] = [];
  let truncated = false;
  wb.eachSheet((sheet) => {
    const rows: string[] = [];
    sheet.eachRow({ includeEmpty: false }, (row, n) => {
      if (rows.length >= MAX_SHEET_ROWS) { truncated = true; return; }
      const values = (row.values as unknown[]).slice(1).map(cellText);
      while (values.length && !values[values.length - 1]) values.pop();
      if (values.some((x) => x)) rows.push(`${n}: ${values.join(" | ")}`);
    });
    parts.push(`--- Sheet "${sheet.name}" (${sheet.rowCount} rows) ---\n${rows.join("\n")}`);
  });
  const r = cut(parts.join("\n\n"));
  return { kind: "text", text: r.text, truncated: r.truncated || truncated };
}

async function readDocx(bytes: Uint8Array): Promise<FileContent> {
  const mammoth = await import("mammoth");
  const { value } = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
  return { kind: "text", ...cut(value) };
}

/** The readable content of a file's bytes. */
export async function extractContent(bytes: Uint8Array, name: string, mime: string): Promise<FileContent> {
  const reader = readerFor(name, mime);
  try {
    switch (reader) {
      case "pdf": return await readPdf(bytes);
      case "xlsx": return await readXlsx(bytes);
      case "csv": return { kind: "text", ...cut(new TextDecoder("utf-8").decode(bytes)) };
      case "docx": return await readDocx(bytes);
      case "image": {
        const type = IMAGE_TYPES.has(mime) ? mime : name.toLowerCase().endsWith(".png") ? "image/png" : name.toLowerCase().endsWith(".webp") ? "image/webp" : "image/jpeg";
        return { kind: "image", data: Buffer.from(bytes).toString("base64"), mimeType: type };
      }
      default: return { kind: "none", reason: "This file type can't be read here. Use the link to open it." };
    }
  } catch {
    return { kind: "none", reason: "The file couldn't be read (it may be damaged or password-protected). Use the link to open it." };
  }
}

/** Reads a web stream into memory, stopping with null past `max` bytes. */
export async function readAll(stream: ReadableStream<Uint8Array>, max = MAX_READ_BYTES): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}
