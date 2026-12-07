import "server-only";
import { getCurrentProfile } from "@/lib/auth";
import { publicEnv } from "@/lib/env";

/** The signed-in active admin of a company with the projects module, or null. */
export async function driveAdmin() {
  const profile = await getCurrentProfile();
  if (!profile?.is_active || !profile.roles.includes("admin") || !profile.features.includes("projects")) return null;
  return profile;
}

/** Must match an "Authorized redirect URI" of the Google OAuth client exactly. */
export function driveRedirectUri(origin: string) {
  return `${(publicEnv.appUrl || origin).replace(/\/$/, "")}/api/drive/callback`;
}

export const STATE_COOKIE = "crm_drive_oauth";
