"use server";

import { z } from "zod";
import { dbError } from "@/lib/errors";
import { addPermission, DriveError, dropToken, removePermission } from "@/lib/google-drive";
import { createAdminClient } from "@/lib/supabase/admin";
import { runAction } from "@/server/action-utils";
import { activeConnection, ensureProjectDriveId } from "@/server/drive";
import { syncCompany } from "@/server/drive-sync";

/** Admin of a company with the projects module (checked again here; the page only hides buttons). */
function projectsAdmin(profile: { features: string[] }) {
  return profile.features.includes("projects");
}

/** Runs the Drive sync for this company now (the same work as the 5-minute cron). */
export async function syncDriveNow(input: unknown) {
  return runAction(["admin"], z.object({}), input ?? {}, async (_d, { profile }) => {
    if (!projectsAdmin(profile)) return dbError({ message: "forbidden" });
    const conn = await activeConnection(profile.company.id);
    if (!conn) return { ok: false, error: "Connect Google Drive first." };
    const r = await syncCompany(conn, 45_000);
    if (r.error === "busy") return { ok: false, error: "A sync is already running. Try again in a minute." };
    if (r.error) return { ok: false, error: r.error };
    return { ok: true, data: r };
  });
}

/**
 * Stops using Drive: the token is deleted from Vault. Files already on Drive stay there (and their
 * mappings stay), but can't be opened until the same Google account is connected again. New uploads go
 * to Tigris meanwhile.
 */
export async function disconnectDrive(input: unknown) {
  return runAction(["admin"], z.object({}), input ?? {}, async (_d, { profile }) => {
    if (!projectsAdmin(profile)) return dbError({ message: "forbidden" });
    const { error } = await createAdminClient().rpc("drive_forget_connection", { p_company_id: profile.company.id });
    if (error) return dbError(error);
    dropToken(profile.company.id);
    return { ok: true, data: undefined };
  });
}

export type DriveShare = {
  id: string; email: string; role: "reader" | "writer"; created_at: string;
  project: { id: string; code: string; name: string } | null;
};

/** Who the Drive folders are shared with (admin). */
export async function listDriveShares(input: unknown) {
  return runAction<z.ZodObject, { shares: DriveShare[]; projects: { id: string; code: string; name: string }[] }>(
    ["admin"], z.object({}), input ?? {}, async (_d, { supabase, profile }) => {
      if (!projectsAdmin(profile)) return dbError({ message: "forbidden" });
      const { data: rows, error } = await createAdminClient().from("drive_shares")
        .select("id, email, role, project_id, created_at").eq("company_id", profile.company.id)
        .order("created_at", { ascending: false }).limit(500);
      if (error) return dbError(error);
      // Projects through the admin's own client (RLS), for names and the picker.
      const { data: projects, error: pError } = await supabase.from("projects").select("id, code, name")
        .is("archived_at", null).order("created_at", { ascending: false }).limit(500);
      if (pError) return dbError(pError);
      const byId = new Map((projects ?? []).map((p) => [p.id, p]));
      const missing = (rows ?? []).filter((r) => r.project_id && !byId.has(r.project_id)).map((r) => r.project_id!);
      if (missing.length) {
        const { data: more } = await supabase.from("projects").select("id, code, name").in("id", missing);
        for (const p of more ?? []) byId.set(p.id, p);
      }
      return {
        ok: true,
        data: {
          shares: (rows ?? []).map((r) => ({
            id: r.id, email: r.email, role: r.role as DriveShare["role"], created_at: r.created_at,
            project: r.project_id ? byId.get(r.project_id) ?? { id: r.project_id, code: "", name: "Project" } : null,
          })),
          projects: projects ?? [],
        },
      };
    });
}

const shareSchema = z.object({
  emails: z.array(z.email().trim().toLowerCase().max(254)).min(1).max(20),
  scope: z.enum(["all", "projects"]),
  projectIds: z.array(z.uuid()).max(100).default([]),
  role: z.enum(["reader", "writer"]),
});

/**
 * Shares the CRM's Drive folder ("all": every project, new ones too) or the picked projects' folders with
 * Google accounts. Payment proofs and other restricted folders are in a separate admins-only Drive folder,
 * so they are never part of a share. Sharing again with another access level replaces the old share.
 */
export async function shareDriveFolders(input: unknown) {
  return runAction<typeof shareSchema, { shared: number; failed: { email: string; error: string }[] }>(
    ["admin"], shareSchema, input, async (d, { supabase, profile }) => {
      if (!projectsAdmin(profile)) return dbError({ message: "forbidden" });
      const conn = await activeConnection(profile.company.id);
      if (!conn) return { ok: false, error: "Connect Google Drive first." };
      let targets: { projectId: string | null; driveId: string }[];
      if (d.scope === "all") targets = [{ projectId: null, driveId: conn.root_folder_id }];
      else {
        if (!d.projectIds.length) return { ok: false, error: "Pick at least one project." };
        const { data: projects, error } = await supabase.from("projects").select("id").in("id", d.projectIds).is("archived_at", null);
        if (error) return dbError(error);
        if (!projects?.length) return { ok: false, error: "Those projects weren't found." };
        targets = [];
        for (const p of projects) targets.push({ projectId: p.id, driveId: await ensureProjectDriveId(conn, p.id) });
      }
      if (d.emails.length * targets.length > 200) return { ok: false, error: "Too many at once: share with fewer people or projects." };
      if (d.emails.includes(conn.google_email)) return { ok: false, error: `${conn.google_email} owns the folders already.` };

      const admin = createAdminClient();
      const emails = [...new Set(d.emails)];
      const { data: existing } = await admin.from("drive_shares").select("id, email, project_id, role, drive_id, permission_id")
        .eq("company_id", conn.company_id).in("email", emails);
      let shared = 0;
      const failed: { email: string; error: string }[] = [];
      for (const email of emails) {
        for (const t of targets) {
          const old = (existing ?? []).find((r) => r.email === email && r.project_id === t.projectId);
          if (old && old.role === d.role && old.drive_id === t.driveId) { shared++; continue; }
          try {
            if (old) {
              await removePermission(conn.company_id, old.drive_id, old.permission_id);
              await admin.from("drive_shares").delete().eq("id", old.id);
            }
            const permissionId = await addPermission(conn.company_id, t.driveId, email, d.role);
            const { error } = await admin.from("drive_shares").insert({
              company_id: conn.company_id, email, project_id: t.projectId, role: d.role, drive_id: t.driveId,
              permission_id: permissionId, created_by: profile.id,
            });
            if (error) throw new Error(error.message);
            shared++;
          } catch (e) {
            const msg = e instanceof DriveError && e.status === 400
              ? "Google refused this address (not a Google account, or sharing outside your organisation is off)"
              : "couldn't share, try again";
            if (!failed.some((f) => f.email === email)) failed.push({ email, error: msg });
          }
        }
      }
      return { ok: true, data: { shared, failed } };
    });
}

/** Stops sharing one folder with one person. */
export async function removeDriveShare(input: unknown) {
  return runAction(["admin"], z.object({ id: z.uuid() }), input, async (d, { profile }) => {
    if (!projectsAdmin(profile)) return dbError({ message: "forbidden" });
    const conn = await activeConnection(profile.company.id);
    if (!conn) return { ok: false, error: "Connect Google Drive first." };
    const admin = createAdminClient();
    const { data: row } = await admin.from("drive_shares").select("id, drive_id, permission_id")
      .eq("id", d.id).eq("company_id", conn.company_id).maybeSingle();
    if (!row) return dbError({ message: "not_found" });
    await removePermission(conn.company_id, row.drive_id, row.permission_id);
    await admin.from("drive_shares").delete().eq("id", row.id);
    return { ok: true, data: undefined };
  });
}
