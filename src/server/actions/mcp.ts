"use server";

import { z } from "zod";
import { dbError } from "@/lib/errors";
import { runAction } from "@/server/action-utils";

// Settings → ChatGPT (admins): secret MCP links for the current company (migration 20261008007100).
// The user's own client; the database checks for an active admin of the current company.

export type McpLink = {
  id: string; label: string; sections: ("leads" | "projects" | "finance")[];
  rate_per_minute: 30 | 60 | 120; file_link_minutes: 5 | 15 | 60; alert_new_place: boolean;
  expires_at: string | null; created_at: string; created_by: string | null; revoked_at: string | null; revoked_by: string | null;
  last_used_at: string | null; use_count: number; status: "active" | "revoked" | "expired" | "creator_inactive";
};

export type McpLinkUse = { id: number; at: string; tool: string; ip: string | null; user_agent: string | null; ok: boolean };

const settings = z.object({
  label: z.string().trim().min(1, "Give the link a name.").max(80),
  sections: z.array(z.enum(["leads", "projects", "finance"])).min(1, "Pick at least one.").max(3),
  expiresInDays: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(365), z.null()]),
  ratePerMinute: z.union([z.literal(30), z.literal(60), z.literal(120)]),
  fileLinkMinutes: z.union([z.literal(5), z.literal(15), z.literal(60)]),
  alertNewPlace: z.boolean(),
});

/** The current company's links (newest first, working ones before revoked ones). Never the token. */
export async function listMcpLinks(input: unknown = {}) {
  return runAction(["admin"], z.object({}), input, async (_d, { supabase }) => {
    const { data, error } = await supabase.rpc("list_mcp_links");
    if (error) return dbError(error);
    return { ok: true, data: (data ?? []) as unknown as McpLink[] };
  });
}

/** Creates a link; the token comes back once and is never readable again. */
export async function createMcpLink(input: unknown) {
  return runAction(["admin"], settings, input, async (d, { supabase }) => {
    const { data, error } = await supabase.rpc("create_mcp_link", {
      p_label: d.label, p_sections: d.sections, p_expires_in_days: d.expiresInDays as number,
      p_rate_per_minute: d.ratePerMinute, p_file_link_minutes: d.fileLinkMinutes, p_alert_new_place: d.alertNewPlace,
    });
    if (error) return dbError(error);
    return { ok: true, data: data as unknown as McpLink & { token: string } };
  });
}

/** Changes a link's settings; `keepExpiry` leaves its expiry date as it is. */
export async function updateMcpLink(input: unknown) {
  const schema = settings.extend({ id: z.uuid(), keepExpiry: z.boolean() });
  return runAction(["admin"], schema, input, async (d, { supabase }) => {
    const { data, error } = await supabase.rpc("update_mcp_link", {
      p_id: d.id, p_label: d.label, p_sections: d.sections, p_expires_in_days: d.expiresInDays as number,
      p_rate_per_minute: d.ratePerMinute, p_file_link_minutes: d.fileLinkMinutes, p_alert_new_place: d.alertNewPlace,
      p_keep_expiry: d.keepExpiry,
    });
    if (error) return dbError(error);
    return { ok: true, data: data as unknown as McpLink };
  });
}

export async function revokeMcpLink(input: unknown) {
  return runAction(["admin"], z.object({ id: z.uuid() }), input, async (d, { supabase }) => {
    const { error } = await supabase.rpc("revoke_mcp_link", { p_id: d.id });
    if (error) return dbError(error);
    return { ok: true, data: undefined };
  });
}

export async function listMcpLinkUses(input: unknown) {
  const schema = z.object({ id: z.uuid(), page: z.number().int().min(1).max(10_000).default(1) });
  return runAction(["admin"], schema, input, async (d, { supabase }) => {
    const { data, error } = await supabase.rpc("mcp_link_uses", { p_id: d.id, p_page: d.page, p_page_size: 50 });
    if (error) return dbError(error);
    return { ok: true, data: data as unknown as { items: McpLinkUse[]; page: number; pageSize: number; total: number; hasNextPage: boolean } };
  });
}
