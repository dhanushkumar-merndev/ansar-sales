import { crc32 } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { canRead, extractContent, readAll, readerFor, MAX_READ_BYTES } from "@/server/mcp/extract";

/** A one-page PDF with a text layer, written by hand (offsets computed). */
function tinyPdf(text: string) {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 18 Tf 20 100 Td (${text}) Tj ET`;
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}

/** A minimal Word file: an uncompressed zip with the three parts Word needs. */
function tinyDocx(text: string) {
  const files: [string, string][] = [
    ["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ["word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`],
  ];
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, body] of files) {
    const data = Buffer.from(body);
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(data.length, 24); dir.writeUInt16LE(nameBuf.length, 28); dir.writeUInt32LE(offset, 42);
    parts.push(local, nameBuf, data);
    central.push(dir, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const dirBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dirBuf.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, dirBuf, end]));
}

describe("which files ChatGPT can read", () => {
  it("picks a reader by extension or type", () => {
    expect(readerFor("BOQ R2.pdf", "application/pdf")).toBe("pdf");
    expect(readerFor("BOQ.xlsx", "application/octet-stream")).toBe("xlsx");
    expect(readerFor("rates.csv", "text/csv")).toBe("csv");
    expect(readerFor("scope.docx", "")).toBe("docx");
    expect(readerFor("site.JPG", "image/jpeg")).toBe("image");
    expect(readerFor("plan.dwg", "image/vnd.dwg")).toBeNull();
    expect(readerFor("walk.mp4", "video/mp4")).toBeNull();
  });

  it("refuses unsupported, oversized files and big photos before downloading", () => {
    expect(canRead("plan.dwg", "image/vnd.dwg", 10).ok).toBe(false);
    expect(canRead("big.pdf", "application/pdf", MAX_READ_BYTES + 1).ok).toBe(false);
    expect(canRead("site.png", "image/png", 6 * 1024 * 1024).ok).toBe(false);
    expect(canRead("site.png", "image/png", 1024)).toEqual({ ok: true, reader: "image" });
  });
});

describe("reading files", () => {
  it("reads the text of a PDF, page by page", async () => {
    const r = await extractContent(tinyPdf("Total BOQ value 4,50,000"), "BOQ.pdf", "application/pdf");
    expect(r.kind).toBe("text");
    if (r.kind !== "text") return;
    expect(r.text).toContain("--- Page 1 ---");
    expect(r.text).toContain("Total BOQ value 4,50,000");
    expect(r.pages).toBe(1);
  });

  it("reads every sheet of an Excel file as rows", async () => {
    const ExcelJS = (await import("exceljs")).default;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("BOQ");
    ws.addRow(["Item", "Qty", "Rate", "Amount"]);
    ws.addRow(["Lawn", 120, 85, { formula: "B2*C2", result: 10200 }]);
    const bytes = new Uint8Array(await wb.xlsx.writeBuffer());
    const r = await extractContent(bytes, "BOQ.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(r.kind).toBe("text");
    if (r.kind !== "text") return;
    expect(r.text).toContain('--- Sheet "BOQ"');
    expect(r.text).toContain("1: Item | Qty | Rate | Amount");
    expect(r.text).toContain("2: Lawn | 120 | 85 | 10200");
  });

  it("reads CSV and Word text, and sends photos as images", async () => {
    const csv = await extractContent(new TextEncoder().encode("a,b\n1,2\n"), "x.csv", "text/csv");
    expect(csv).toMatchObject({ kind: "text", text: "a,b\n1,2", truncated: false });

    const docx = await extractContent(tinyDocx("Scope of work: front lawn"), "scope.docx", "");
    expect(docx).toMatchObject({ kind: "text" });
    if (docx.kind === "text") expect(docx.text).toContain("Scope of work: front lawn");

    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(await extractContent(png, "site.png", "image/png")).toEqual({ kind: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" });
  });

  it("explains instead of failing on a broken file or an unsupported type", async () => {
    expect((await extractContent(new TextEncoder().encode("not a pdf"), "x.pdf", "application/pdf")).kind).toBe("none");
    expect((await extractContent(new Uint8Array([1, 2]), "x.dwg", "image/vnd.dwg")).kind).toBe("none");
  });

  it("stops reading past the limit", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array(10)); c.enqueue(new Uint8Array(10)); c.close(); },
    });
    expect(await readAll(stream, 15)).toBeNull();
    const small = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(Uint8Array.from([1, 2])); c.enqueue(Uint8Array.from([3])); c.close(); } });
    expect(Array.from((await readAll(small, 15))!)).toEqual([1, 2, 3]);
  });
});
