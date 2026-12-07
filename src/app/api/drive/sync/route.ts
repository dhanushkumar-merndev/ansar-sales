import { NextResponse, type NextRequest } from "next/server";
import { driveConfigured } from "@/lib/google-drive";
import { createAdminClient } from "@/lib/supabase/admin";
import { safeEqual } from "@/lib/telegram";
import { CONNECTION_COLUMNS } from "@/server/drive";
import { syncCompany } from "@/server/drive-sync";

export const maxDuration = 120;

/** Stop starting companies after this long. */
const BUDGET_MS = 90_000;

/** Drive sync every 5 minutes, called by Supabase Cron (private.invoke_drive_sync) with DRIVE_SYNC_SECRET. */
export async function POST(request: NextRequest) {
  const secret = process.env.DRIVE_SYNC_SECRET;
  const auth = request.headers.get("authorization") ?? "";
  if (!secret || !safeEqual(auth, `Bearer ${secret}`)) return new NextResponse(null, { status: 401 });
  if (!driveConfigured()) return NextResponse.json({ ok: false, error: "not_configured" }, { status: 503 });

  const started = Date.now();
  const { data: conns, error } = await createAdminClient().from("drive_connections")
    .select(CONNECTION_COLUMNS)
    .eq("status", "active").order("last_sync_at", { ascending: true, nullsFirst: true }).limit(20);
  if (error) return NextResponse.json({ ok: false }, { status: 500 });
  const results: Record<string, unknown> = {};
  for (const c of conns ?? []) {
    const left = BUDGET_MS - (Date.now() - started);
    if (left < 15_000) break;
    results[c.company_id] = await syncCompany(c, Math.min(left, 60_000));
  }
  return NextResponse.json({ ok: true, results });
}
