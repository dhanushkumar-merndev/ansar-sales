import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { activeConnection, copyBatchToDrive } from "@/server/drive";
import { driveAdmin } from "@/server/drive-auth";

export const maxDuration = 300;

const bodySchema = z.object({ skip: z.array(z.string().max(300)).max(500).default([]) });

/**
 * Admin: copies project files that are still on Tigris to Drive, a batch per call (the Settings page
 * calls again until none are left). Tigris keeps its copies; nothing is deleted.
 */
export async function POST(request: NextRequest) {
  const profile = await driveAdmin();
  if (!profile) return NextResponse.json({ ok: false, error: "You don't have permission to do that." }, { status: 403 });
  const conn = await activeConnection(profile.company.id);
  if (!conn) return NextResponse.json({ ok: false, error: "Connect Google Drive first." }, { status: 409 });
  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Invalid request." }, { status: 400 });
  try {
    const r = await copyBatchToDrive(conn, 200_000, new Set(parsed.data.skip));
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message.slice(0, 200) : "Copy failed." }, { status: 502 });
  }
}
