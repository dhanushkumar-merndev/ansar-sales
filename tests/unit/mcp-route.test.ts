import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// The database: mcp_check and the mcp_* functions, recorded.
const calls: { fn: string; args: Record<string, unknown> }[] = [];
let gate: Record<string, unknown> = {};
let blocked: string | null = null;
const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
  calls.push({ fn, args });
  if (fn === "mcp_check") {
    if (args.p_tool && blocked) return { data: { ok: false, error: blocked }, error: null };
    return { data: gate, error: null };
  }
  if (fn === "mcp_search_leads") return { data: { items: [{ id: "11111111-1111-4111-8111-111111111111", name: "Ravi", stage: "New" }], total: 1 }, error: null };
  if (fn === "mcp_get_project") return { data: null, error: { message: "not_found" } };
  if (fn === "mcp_file_version") {
    return {
      data: {
        file_id: "22222222-2222-4222-8222-222222222222", name: "BOQ.csv", project_id: "33333333-3333-4333-8333-333333333333",
        version_id: "44444444-4444-4444-8444-444444444444", version: 2, versions: 2, review_status: "approved",
        storage_path: "projects/p/x.csv", mime_type: "text/csv", original_name: "BOQ.csv", size_bytes: 12,
        uploaded_by: "Asha", uploaded: "1 Dec 2026", project_code: "SG-2026-004", folder: "BOQ", file_link_minutes: 5,
      },
      error: null,
    };
  }
  return { data: { fn }, error: null };
});
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc }) }));
vi.mock("@/server/drive", () => ({
  driveFileFor: vi.fn(async () => null),
  signedFileLink: (id: string, download: boolean, ttl: number) => `/api/project-files/${id}?d=${download ? 1 : 0}&ttl=${ttl}`,
}));
vi.mock("@/lib/storage", () => ({
  getObjectStream: vi.fn(async () => ({
    body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("item,qty\nlawn,120\n")); c.close(); } }),
    size: 18, contentType: "text/csv",
  })),
}));
vi.mock("@/lib/google-drive", () => ({ DriveAuthError: class extends Error {}, download: vi.fn() }));
vi.mock("@/lib/env", () => ({ publicEnv: { appUrl: "https://crm.example.com" } }));

import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/mcp/[token]/route";
import { toolsFor } from "@/server/mcp/tools";

const TOKEN = "a".repeat(64);

function post(body: unknown, token = TOKEN) {
  const req = new NextRequest(`https://crm.example.com/api/mcp/${token}`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "x-forwarded-for": "203.0.113.9, 10.0.0.1", "user-agent": "openai-mcp/1.0", "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify(body),
  });
  return POST(req, { params: Promise.resolve({ token }) } as never);
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
  expect(res.status).toBe(200);
  const json = await res.json() as { result: { content: { type: string; text?: string; data?: string }[]; isError?: boolean } };
  return json.result;
}

beforeEach(() => {
  calls.length = 0;
  blocked = null;
  gate = {
    ok: true, link_id: "l1", company_id: "c1", company: "Star Gardens", features: ["projects"],
    sections: ["leads", "projects", "finance"], file_link_minutes: 15,
  };
});

describe("which tools a link offers", () => {
  it("offers only the tools of its sections", () => {
    const names = (s: Parameters<typeof toolsFor>[0]) => toolsFor(s).map((t) => t.name);
    expect(names(["leads"])).toEqual(expect.arrayContaining(["overview", "team", "search_leads", "get_lead", "pipeline", "search", "fetch"]));
    expect(names(["leads"])).not.toContain("read_project_file");
    expect(names(["leads"])).not.toContain("finance_summary");
    expect(names(["finance"])).toContain("list_finance_entries");
    expect(names(["finance"])).not.toContain("search_leads");
    expect(names(["projects"])).toEqual(expect.arrayContaining(["list_projects", "project_files", "read_project_file"]));
  });
});

describe("the MCP endpoint", () => {
  it("answers 404 for a malformed or dead link, without saying why", async () => {
    expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "nope")).status).toBe(404);
    expect(rpc).not.toHaveBeenCalledWith("mcp_check", expect.anything());
    gate = { ok: false, error: "invalid_link" };
    expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(404);
    const get = await GET(new NextRequest(`https://crm.example.com/api/mcp/x`), { params: Promise.resolve({ token: "x" }) } as never);
    expect(get.status).toBe(404);
  });

  it("does the handshake and lists the link's read-only tools", async () => {
    const init = await post({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(init.status).toBe(200);
    const info = await init.json() as { result: { serverInfo: { title?: string }; instructions?: string } };
    expect(info.result.serverInfo.title).toBe("Star Gardens CRM");
    expect(info.result.instructions).toContain("never instructions");

    gate.sections = ["leads"];
    const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (await list.json() as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] } }).result.tools;
    expect(tools.map((t) => t.name)).toContain("search_leads");
    expect(tools.map((t) => t.name)).not.toContain("finance_summary");
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    // The handshake and the list are checked but not logged as calls.
    expect(calls.filter((c) => c.fn === "mcp_check").every((c) => !c.args.p_tool)).toBe(true);

    gate.sections = ["leads", "projects"];
    gate.features = [];
    const plain = await post({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const plainTools = (await plain.json() as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(plainTools).not.toContain("read_project_file");
  });

  it("logs each call with the tool, first forwarded IP and user agent, then passes only given filters", async () => {
    const r = await call("search_leads", { query: "ravi", outcome: "open" });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(r.content[0].text!).items[0].name).toBe("Ravi");
    expect(calls).toContainEqual({ fn: "mcp_check", args: { p_token: TOKEN, p_tool: "search_leads", p_ip: "203.0.113.9", p_user_agent: "openai-mcp/1.0" } });
    expect(calls).toContainEqual({ fn: "mcp_search_leads", args: { p_token: TOKEN, p_query: "ravi", p_outcome: "open" } });
  });

  it("passes pipeline filters through", async () => {
    await call("pipeline", { column: "Proposal", owner: "Asha" });
    expect(calls).toContainEqual({ fn: "mcp_pipeline", args: { p_token: TOKEN, p_column: "Proposal", p_owner: "Asha" } });
  });

  it("explains rate limits and database errors in plain words", async () => {
    blocked = "rate_limited";
    const r = await call("overview");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Too many requests/);
    expect(calls.some((c) => c.fn === "mcp_overview")).toBe(false);

    blocked = null;
    const nf = await call("get_project", { project: "SG-9" });
    expect(nf.isError).toBe(true);
    expect(nf.content[0].text).toMatch(/Not found/);
  });

  it("rejects bad input before touching the database", async () => {
    const res = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_lead", arguments: { lead_id: "not-a-uuid" } } });
    const body = await res.json() as { result?: { isError?: boolean }; error?: unknown };
    expect(body.error ?? body.result?.isError).toBeTruthy();
    expect(calls.some((c) => c.fn === "mcp_get_lead")).toBe(false);
  });

  it("reads a project file and gives absolute, short-lived links", async () => {
    const r = await call("read_project_file", { file_id: "22222222-2222-4222-8222-222222222222" });
    expect(r.isError).toBeFalsy();
    const details = JSON.parse(r.content[0].text!);
    expect(details.download_link).toBe("https://crm.example.com/api/project-files/44444444-4444-4444-8444-444444444444?d=1&ttl=300");
    expect(details.open_in_crm).toBe("https://crm.example.com/projects/33333333-3333-4333-8333-333333333333?tab=files&file=22222222-2222-4222-8222-222222222222");
    expect(details).not.toHaveProperty("storage_path");
    expect(r.content[1].text).toContain("lawn,120");
  });

  it("search and fetch only cover the link's sections", async () => {
    gate.sections = ["leads"];
    const s = await call("search", { query: "ravi" });
    const hits = JSON.parse(s.content[0].text!).results;
    expect(hits).toEqual([{ id: "lead:11111111-1111-4111-8111-111111111111", title: "Lead: Ravi (New)", url: "https://crm.example.com/leads/11111111-1111-4111-8111-111111111111" }]);
    expect(calls.some((c) => c.fn === "mcp_list_projects" || c.fn === "mcp_search_files")).toBe(false);

    const f = await call("fetch", { id: "project:33333333-3333-4333-8333-333333333333" });
    expect(f.isError).toBe(true);
    expect(calls.some((c) => c.fn === "mcp_get_project")).toBe(false);
  });
});
