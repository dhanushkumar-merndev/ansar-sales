"use server";

import { z } from "zod";
import { dbError } from "@/lib/errors";
import { BOARD_COLUMNS } from "@/lib/pipeline";
import { runAction } from "@/server/action-utils";

const ROLES: ("admin" | "sales")[] = ["admin", "sales"];
const toggleSchema = z.object({ id: z.uuid(), on: z.boolean() });

export type StarState = { starred: boolean; pinned_at: string | null };

export async function toggleLeadStar(input: unknown) {
  return runAction(ROLES, toggleSchema, input, async (d, { supabase }) => {
    const { data, error } = await supabase.rpc("set_lead_star", { p_lead_id: d.id, p_starred: d.on });
    if (error) return dbError(error);
    return { ok: true, data: data as unknown as StarState };
  });
}

/** Pinning also stars the lead. At most 10 pins (enforced by the database). */
export async function toggleLeadPin(input: unknown) {
  return runAction(ROLES, toggleSchema, input, async (d, { supabase }) => {
    const { data, error } = await supabase.rpc("set_lead_pin", { p_lead_id: d.id, p_pinned: d.on });
    if (error) return dbError(error);
    return { ok: true, data: data as unknown as StarState };
  });
}

/** Projects module: put a lead on the Pipeline page or take it off (a team-wide mark, not per user). */
export async function toggleLeadPipeline(input: unknown) {
  return runAction(ROLES, toggleSchema, input, async (d, { supabase }) => {
    const { error } = await supabase.rpc("set_lead_in_pipeline", { p_lead_id: d.id, p_on: d.on });
    if (error) return dbError(error);
    return { ok: true, data: { in_pipeline: d.on } };
  });
}

/** Projects module: move a pipeline lead to another board column (Qualified, Proposal, Follow Up, Closing). */
export async function moveLeadOnBoard(input: unknown) {
  return runAction(ROLES, z.object({ id: z.uuid(), column: z.enum(BOARD_COLUMNS) }), input, async (d, { supabase }) => {
    const { error } = await supabase.rpc("set_lead_pipeline_column", { p_lead_id: d.id, p_column: d.column });
    if (error) return dbError(error);
    return { ok: true, data: { column: d.column } };
  });
}

export async function toggleFollowUpStar(input: unknown) {
  return runAction(ROLES, toggleSchema, input, async (d, { supabase }) => {
    const { data, error } = await supabase.rpc("set_follow_up_star", { p_follow_up_id: d.id, p_starred: d.on });
    if (error) return dbError(error);
    return { ok: true, data: data as unknown as StarState };
  });
}

export async function toggleFollowUpPin(input: unknown) {
  return runAction(ROLES, toggleSchema, input, async (d, { supabase }) => {
    const { data, error } = await supabase.rpc("set_follow_up_pin", { p_follow_up_id: d.id, p_pinned: d.on });
    if (error) return dbError(error);
    return { ok: true, data: data as unknown as StarState };
  });
}
