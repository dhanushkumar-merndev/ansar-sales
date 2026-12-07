import { NextResponse, type NextRequest } from "next/server";
import {
  aboutEmail, createFolderWithToken, dropToken, exchangeCode, getFileWithToken, startPageTokenWithToken,
} from "@/lib/google-drive";
import { createAdminClient } from "@/lib/supabase/admin";
import { safeEqual } from "@/lib/telegram";
import { getConnection } from "@/server/drive";
import { driveAdmin, driveRedirectUri, STATE_COOKIE } from "@/server/drive-auth";

/**
 * Google → here after consent. Checks the state against the cookie and the signed-in admin, keeps the
 * refresh token in Vault, and makes (or reuses) the company's root folder in that Drive.
 */
export async function GET(request: NextRequest) {
  const back = (result: string) => {
    const url = new URL("/settings", request.url);
    url.searchParams.set("tab", "drive");
    url.searchParams.set("drive", result);
    const res = NextResponse.redirect(url);
    res.cookies.set(STATE_COOKIE, "", { path: "/api/drive", maxAge: 0 });
    return res;
  };
  const q = request.nextUrl.searchParams;
  if (q.get("error")) return back("cancelled");
  const [state, companyId, userId] = (request.cookies.get(STATE_COOKIE)?.value ?? "").split(".");
  const code = q.get("code");
  if (!state || !code || !safeEqual(state, q.get("state") ?? "")) return back("failed");
  const profile = await driveAdmin();
  if (!profile || profile.company.id !== companyId || profile.id !== userId) return back("failed");

  try {
    const tokens = await exchangeCode(code, driveRedirectUri(request.nextUrl.origin));
    if (!tokens.refresh_token) return back("no_refresh_token");
    if (!(tokens.scope ?? "").split(" ").includes("https://www.googleapis.com/auth/drive")) return back("scope");
    const email = (await aboutEmail(tokens.access_token!)).toLowerCase();

    const old = await getConnection(companyId);
    let root: string | null = null;
    if (old) {
      // Files already on Drive live in the old account: only that account can take over.
      const { count } = await createAdminClient().from("drive_items").select("drive_id", { count: "exact", head: true }).eq("company_id", companyId);
      if (old.google_email !== email && (count ?? 0) > 0) {
        const url = new URL("/settings", request.url);
        url.searchParams.set("tab", "drive");
        url.searchParams.set("drive", "wrong_account");
        url.searchParams.set("expected", old.google_email);
        const res = NextResponse.redirect(url);
        res.cookies.set(STATE_COOKIE, "", { path: "/api/drive", maxAge: 0 });
        return res;
      }
      if (old.google_email === email) {
        const f = await getFileWithToken(tokens.access_token!, old.root_folder_id);
        if (f && !f.trashed) root = f.id;
      }
    }
    if (!root) root = (await createFolderWithToken(tokens.access_token!, `${profile.company.name} — CRM project files`)).id;
    const changes = await startPageTokenWithToken(tokens.access_token!);

    const { error } = await createAdminClient().rpc("drive_save_connection", {
      p_company_id: companyId, p_email: email, p_refresh_token: tokens.refresh_token, p_root_folder_id: root,
      p_changes_token: changes, p_actor: profile.id,
    });
    if (error) return back("failed");
    dropToken(companyId);
    return back("connected");
  } catch {
    return back("failed");
  }
}
