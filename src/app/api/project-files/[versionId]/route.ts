import { NextResponse, type NextRequest } from "next/server";
import { DriveAuthError, download } from "@/lib/google-drive";
import { presignGet } from "@/lib/storage";
import { createAdminClient } from "@/lib/supabase/admin";
import { driveFileFor, verifyFileLink } from "@/server/drive";

export const maxDuration = 300;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PASS_HEADERS = ["content-length", "content-range", "accept-ranges", "etag", "last-modified"];

/** RFC 6266 attachment / inline with an ASCII fallback and the UTF-8 name. */
function disposition(kind: "attachment" | "inline", name: string) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * One project file version kept on Google Drive, streamed through the app (staff and clients never get a
 * Google token). The link was signed by signProjectFileUrl / portalFileUrl after RLS allowed the read, and
 * expires like a presigned URL. Range requests pass through, so videos seek and PDFs load in parts.
 */
export async function GET(request: NextRequest, { params }: RouteContext<"/api/project-files/[versionId]">) {
  const { versionId } = await params;
  const q = request.nextUrl.searchParams;
  const link = UUID_RE.test(versionId) ? verifyFileLink(versionId, q.get("e"), q.get("d"), q.get("s")) : null;
  if (!link) return new NextResponse("This link has expired. Open the file again.", { status: 403, headers: { "Cache-Control": "no-store" } });

  const { data: v } = await createAdminClient().from("project_file_versions").select("storage_path, original_name, mime_type").eq("id", versionId).maybeSingle();
  if (!v) return new NextResponse("Not found", { status: 404 });
  const item = await driveFileFor(v.storage_path);
  if (!item) {
    // Not on Drive (an older file still on Tigris): same as before.
    const url = await presignGet("projects", v.storage_path, { expiresIn: 600, ...(link.download ? { downloadName: v.original_name } : {}) });
    return NextResponse.redirect(url, { status: 302, headers: { "Cache-Control": "no-store" } });
  }

  let upstream: Response;
  try {
    upstream = await download(item.company_id, item.drive_id, request.headers.get("range"));
  } catch (e) {
    const msg = e instanceof DriveAuthError ? "Google Drive is disconnected. Ask an admin to reconnect it in Settings." : "Couldn't open the file. Please try again.";
    return new NextResponse(msg, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
  if (!upstream.ok || !upstream.body) {
    const status = upstream.status === 404 ? 404 : upstream.status === 416 ? 416 : 502;
    return new NextResponse(status === 404 ? "This file is no longer in Google Drive." : "Couldn't open the file. Please try again.", { status, headers: { "Cache-Control": "no-store" } });
  }
  const headers = new Headers({
    "Content-Type": v.mime_type || "application/octet-stream",
    "Content-Disposition": disposition(link.download ? "attachment" : "inline", v.original_name),
    // A version's bytes never change; the link itself expires.
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  for (const h of PASS_HEADERS) {
    const val = upstream.headers.get(h);
    if (val) headers.set(h, val);
  }
  if (!headers.has("accept-ranges")) headers.set("Accept-Ranges", "bytes");
  return new NextResponse(upstream.body, { status: upstream.status, headers });
}
