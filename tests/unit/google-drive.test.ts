import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
process.env.SUPABASE_SECRET_KEY = "test-secret-key";
const { baseName, versionName } = await import("@/lib/google-drive");
const { signedFileLink, verifyFileLink } = await import("@/server/drive");

describe("Drive version names", () => {
  it("adds and strips the version suffix", () => {
    expect(versionName("Plan.pdf", 1)).toBe("Plan.pdf");
    expect(versionName("Plan.pdf", 3)).toBe("Plan (v3).pdf");
    expect(versionName("Site photos", 2)).toBe("Site photos (v2)");
    expect(versionName("a.b.final.dwg", 2)).toBe("a.b.final (v2).dwg");
    expect(baseName("Plan (v3).pdf")).toBe("Plan.pdf");
    expect(baseName("Site photos (v2)")).toBe("Site photos");
    expect(baseName("Plan (v3) notes.pdf")).toBe("Plan (v3) notes.pdf");
    for (const n of ["Plan.pdf", "x.tar.zip", "No ext"]) expect(baseName(versionName(n, 7))).toBe(n);
  });
});

describe("signed file links", () => {
  const id = "11111111-2222-3333-4444-555555555555";
  const parse = (url: string) => new URL(url, "https://crm.test").searchParams;

  it("accepts its own link and keeps the download flag", () => {
    const q = parse(signedFileLink(id, true));
    expect(verifyFileLink(id, q.get("e"), q.get("d"), q.get("s"))).toEqual({ download: true });
    const inline = parse(signedFileLink(id, false));
    expect(verifyFileLink(id, inline.get("e"), inline.get("d"), inline.get("s"))).toEqual({ download: false });
  });

  it("refuses tampered, foreign or expired links", () => {
    const q = parse(signedFileLink(id, false));
    expect(verifyFileLink(id, q.get("e"), "1", q.get("s"))).toBeNull(); // inline → download
    expect(verifyFileLink("11111111-2222-3333-4444-666666666666", q.get("e"), q.get("d"), q.get("s"))).toBeNull();
    expect(verifyFileLink(id, String(Number(q.get("e")) + 60), q.get("d"), q.get("s"))).toBeNull();
    expect(verifyFileLink(id, q.get("e"), q.get("d"), null)).toBeNull();
    const old = parse(signedFileLink(id, false, -10));
    expect(verifyFileLink(id, old.get("e"), old.get("d"), old.get("s"))).toBeNull();
  });
});

describe("year/month folders", async () => {
  const { monthFolderName, projectPeriod } = await import("@/server/drive");
  it("names months so Drive sorts them in calendar order", () => {
    expect(monthFolderName(1)).toBe("01 January");
    expect(monthFolderName(12)).toBe("12 December");
  });
  it("files a project by its start date, like the CRM's folder view", () => {
    expect(projectPeriod("2026-12-05")).toEqual({ year: 2026, month: 12 });
    expect(projectPeriod(null, "2027-03-01T10:00:00Z")).toEqual({ year: 2027, month: 3 });
  });
});
