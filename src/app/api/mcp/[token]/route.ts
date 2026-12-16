import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { NextResponse, type NextRequest } from "next/server";
import { publicEnv } from "@/lib/env";
import { createAdminClient } from "@/lib/supabase/admin";
import { buildServer, type Gate } from "@/server/mcp/tools";

// "Connect ChatGPT" (Settings → ChatGPT): the MCP endpoint of one secret link, read-only, one company.
// Stateless Streamable HTTP: a server and transport per request. The token is the only credential;
// the database checks it on every call (migration 20261008007100). Never log the URL's token.

export const maxDuration = 120;

const TOKEN_RE = /^[a-f0-9]{64}$/;

const notFound = () => NextResponse.json(
  { jsonrpc: "2.0", error: { code: -32001, message: "This link isn't valid. Ask an admin for a new one in Settings → ChatGPT." }, id: null },
  { status: 404, headers: { "Cache-Control": "no-store" } },
);

async function handle(request: NextRequest, { params }: RouteContext<"/api/mcp/[token]">) {
  const { token } = await params;
  if (!TOKEN_RE.test(token)) return notFound();

  // No tool name: validates the link without counting a call (handshake, tool list).
  const { data, error } = await createAdminClient().rpc("mcp_check", { p_token: token });
  if (error) return NextResponse.json({ error: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  const gate = data as unknown as Gate | { ok: false };
  if (!gate.ok) return notFound();

  const server = buildServer({
    token,
    ip: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null,
    userAgent: request.headers.get("user-agent"),
    baseUrl: (publicEnv.appUrl || request.nextUrl.origin).replace(/\/$/, ""),
    gate,
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  const res = await transport.handleRequest(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export { handle as GET, handle as POST, handle as DELETE };
