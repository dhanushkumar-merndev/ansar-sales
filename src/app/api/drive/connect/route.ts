import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { authUrl, driveConfigured } from "@/lib/google-drive";
import { driveAdmin, driveRedirectUri, STATE_COOKIE } from "@/server/drive-auth";

/** Admin → Google's consent screen. The state cookie ties the answer to this admin and company. */
export async function GET(request: NextRequest) {
  const settings = new URL("/settings?tab=drive", request.url);
  const profile = await driveAdmin();
  if (!profile) return NextResponse.redirect(new URL("/settings", request.url));
  if (!driveConfigured()) {
    settings.searchParams.set("drive", "not_configured");
    return NextResponse.redirect(settings);
  }
  const state = randomBytes(24).toString("base64url");
  const res = NextResponse.redirect(authUrl(driveRedirectUri(request.nextUrl.origin), state));
  res.cookies.set(STATE_COOKIE, `${state}.${profile.company.id}.${profile.id}`, {
    httpOnly: true, secure: request.nextUrl.protocol === "https:", sameSite: "lax", path: "/api/drive", maxAge: 600,
  });
  return res;
}
