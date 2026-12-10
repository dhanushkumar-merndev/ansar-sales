"use server";

import { updateTag } from "next/cache";
import { z } from "zod";
import { LEAD_TEMPERATURES } from "@/lib/constants";
import { dbError } from "@/lib/errors";
import { LEAD_SORTS, LEAD_VIEWS, leadListArgs } from "@/lib/list-queries";
import { nichesTag } from "@/lib/niches-cache";
import { LOST_REASON_KEYS } from "@/lib/pipeline";
import { STAGE_COLORS } from "@/lib/stages";
import type { createClient } from "@/lib/supabase/server";
import { runAction } from "@/server/action-utils";
import { isLostStage } from "@/server/lead-stage";
import { importLeadsSchema, leadCreateSchema, leadUpdateSchema, noteCorrectionSchema, noteSchema } from "@/lib/validation";

const LEAD_ROLES = ["admin", "sales"] as const satisfies ("admin" | "sales")[];

export async function createLead(input: unknown) {
  return runAction([...LEAD_ROLES], leadCreateSchema, input, async (d, { supabase, profile }) => {
    const { data, error } = await supabase.rpc("create_lead", {
      p_name: d.name,
      p_company_name: d.companyName,
      p_phone: d.phone.display,
      p_phone_normalized: d.phone.e164,
      p_email: d.email,
      p_niche_id: d.niche.id,
      p_new_niche: d.niche.id ? undefined : d.niche.newName,
      p_stage_id: d.stageId,
      // Ignored by the database for Sales; validated as an active sales user for Admin.
      p_owner_id: profile.role === "admin" ? d.ownerId : undefined,
      p_note: d.note,
      p_follow_up_at: d.followUpAt,
      p_follow_up_task: d.followUpTask,
      p_allow_duplicate: d.allowDuplicate,
      p_source_id: d.source?.id,
      p_new_source: d.source?.id ? undefined : d.source?.newName,
    });
    if (error) return dbError(error);
    if (!d.niche.id) updateTag(nichesTag(profile.company.id));
    return { ok: true, data: { id: data } };
  });
}

/**
 * Excel import: creates up to 500 leads in one call. Each row gets the same rules, timeline and
 * permissions as adding one lead; a bad row is reported and the rest still go in. The database
 * sends one summary alert per person instead of one per lead.
 */
export async function importLeads(input: unknown) {
  return runAction([...LEAD_ROLES], importLeadsSchema, input, async (d, { supabase, profile }) => {
    const { data, error } = await supabase.rpc("import_leads", {
      p_rows: d.rows.map((r) => ({
        name: r.name, phone: r.phone.display, phone_normalized: r.phone.e164, email: r.email, company_name: r.companyName,
        niche_id: r.niche.id, new_niche: r.niche.id ? undefined : r.niche.newName, stage_id: r.stageId,
        // Ignored by the database for Sales, as when adding one lead.
        owner_id: profile.role === "admin" ? r.ownerId : undefined, note: r.note,
        source_id: r.source?.id, new_source: r.source?.id ? undefined : r.source?.newName,
      })),
      p_allow_duplicates: d.allowDuplicates,
    });
    if (error) return dbError(error);
    if (d.rows.some((r) => !r.niche.id)) updateTag(nichesTag(profile.company.id));
    return { ok: true, data: data as unknown as { index: number; id?: string; error?: string }[] };
  });
}

export async function updateLead(input: unknown) {
  return runAction([...LEAD_ROLES], leadUpdateSchema, input, async (d, { supabase, profile }) => {
    const { data, error } = await supabase.rpc("update_lead", {
      p_id: d.id,
      p_version: d.version,
      p_name: d.name,
      // Always sent: an empty field clears the company.
      p_company_name: d.companyName ?? "",
      p_phone: d.phone.display,
      p_phone_normalized: d.phone.e164,
      p_email: d.email,
      p_niche_id: d.niche.id,
      p_new_niche: d.niche.id ? undefined : d.niche.newName,
      p_allow_duplicate: d.allowDuplicate,
      // The form always sends the source: none clears it.
      p_set_source: true,
      p_source_id: d.source?.id,
      p_new_source: d.source?.id ? undefined : d.source?.newName,
    });
    if (error) return dbError(error);
    if (!d.niche.id) updateTag(nichesTag(profile.company.id));
    return { ok: true, data: { version: data } };
  });
}

export async function checkDuplicatePhone(input: unknown) {
  return runAction([...LEAD_ROLES], z.object({ phone: z.string().max(40), excludeLeadId: z.uuid().optional() }), input, async (d, { supabase }) => {
    const { normalizePhone } = await import("@/lib/phone");
    const n = normalizePhone(d.phone);
    if (!n) return { ok: true, data: { duplicate: false, visibleLeadId: null as string | null } };
    const { data, error } = await supabase.rpc("check_duplicate_phone", { p_phone_normalized: n.e164, p_exclude_lead_id: d.excludeLeadId });
    if (error) return dbError(error);
    const r = data as { duplicate: boolean; visible_lead_id?: string | null };
    return { ok: true, data: { duplicate: r.duplicate, visibleLeadId: r.visible_lead_id ?? null } };
  });
}

const lostSchema = {
  lostReason: z.enum(LOST_REASON_KEYS).optional(),
  lostNote: z.string().trim().max(500, "At most 500 characters").optional(),
};

/**
 * Moves a lead to another stage of its company's pipeline (the database checks the stage belongs to it).
 * A lost stage needs a reason: the stage, reason and a timeline note are saved together.
 */
export async function setLeadStage(input: unknown) {
  return runAction([...LEAD_ROLES], z.object({ id: z.uuid(), stageId: z.uuid(), ...lostSchema }), input, async (d, { supabase }) => {
    if (await isLostStage(supabase, d.stageId)) {
      if (!d.lostReason) return { ok: false, error: "Pick why the lead was lost.", code: "lost_reason_required" };
      const { error } = await supabase.rpc("set_lead_lost", { p_lead_id: d.id, p_stage_id: d.stageId, p_reason: d.lostReason, p_note: d.lostNote || null });
      if (error) return dbError(error);
      return { ok: true, data: undefined };
    }
    const { data, error } = await supabase.from("leads").update({ stage_id: d.stageId }).eq("id", d.id).select("id").maybeSingle();
    if (error) return dbError(error);
    if (!data) return dbError({ message: "not_found" });
    return { ok: true, data: undefined };
  });
}

/** Saves the dragged order of a lead's notes (shared by everyone who can see the lead). */
export async function reorderLeadNotes(input: unknown) {
  const schema = z.object({ leadId: z.uuid(), ids: z.array(z.uuid()).max(200) });
  return runAction([...LEAD_ROLES], schema, input, async (d, { supabase }) => {
    const { error } = await supabase.rpc("set_lead_note_order", { p_lead_id: d.leadId, p_ids: d.ids });
    if (error) return dbError(error);
    return { ok: true, data: undefined };
  });
}

/** Colours one note card on the call screen (null clears it); shared like the order. */
export async function setLeadNoteColor(input: unknown) {
  const schema = z.object({ leadId: z.uuid(), activityId: z.uuid(), color: z.enum(STAGE_COLORS).nullable() });
  return runAction([...LEAD_ROLES], schema, input, async (d, { supabase }) => {
    const { error } = await supabase.rpc("set_lead_note_color", { p_lead_id: d.leadId, p_activity_id: d.activityId, p_color: d.color });
    if (error) return dbError(error);
    return { ok: true, data: undefined };
  });
}

/** Sets (or clears, with null) how warm a lead is. RLS limits Sales to their own leads. */
export async function setLeadTemperature(input: unknown) {
  return runAction([...LEAD_ROLES], z.object({ id: z.uuid(), temperature: z.enum(LEAD_TEMPERATURES).nullable() }), input, async (d, { supabase }) => {
    const { data, error } = await supabase.from("leads").update({ temperature: d.temperature }).eq("id", d.id).select("id").maybeSingle();
    if (error) return dbError(error);
    if (!data) return dbError({ message: "not_found" });
    return { ok: true, data: undefined };
  });
}

export async function assignLead(input: unknown) {
  return runAction(["admin"], z.object({ id: z.uuid(), ownerId: z.uuid() }), input, async (d, { supabase }) => {
    const { data, error } = await supabase.from("leads").update({ owner_id: d.ownerId }).eq("id", d.id).select("id").maybeSingle();
    if (error) return dbError(error);
    if (!data) return dbError({ message: "not_found" });
    return { ok: true, data: undefined };
  });
}

/** The Leads list's filters and sort, as in the URL (the database checks them again). */
const leadQuerySchema = z.object({
  q: z.string().max(100),
  stage: z.uuid().nullable(),
  niche: z.uuid().nullable(),
  source: z.union([z.literal("facebook"), z.uuid()]).nullable(),
  owner: z.uuid().nullable(),
  temperature: z.enum(LEAD_TEMPERATURES).nullable(),
  from: z.iso.date().nullable(),
  to: z.iso.date().nullable(),
  overdue: z.boolean(),
  archived: z.boolean(),
  starred: z.boolean(),
  by: z.uuid().nullable(),
  view: z.enum(LEAD_VIEWS).nullable(),
  sort: z.enum(LEAD_SORTS),
  dir: z.enum(["asc", "desc"]),
  page: z.int().positive(),
  pageSize: z.int().positive().max(100),
});

const rangeSchema = z.object({ query: leadQuerySchema, from: z.int().positive(), to: z.int().positive(), ownerId: z.uuid() });

export type RangeReassignPreview = {
  from: number; to: number; count: number; fingerprint: string; moving: number; already_owned: number;
  by_owner: { id: string; display_name: string; count: number }[];
};
export type RangeReassignResult = { from: number; to: number; count: number; moved: number };

function reassignRangeRpc(supabase: Awaited<ReturnType<typeof createClient>>, d: z.output<typeof rangeSchema>, fingerprint: string | undefined) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the range replaces the page
  const { p_limit, p_offset, ...filters } = leadListArgs(d.query);
  return supabase.rpc("reassign_lead_range", { ...filters, p_from: d.from, p_to: d.to, p_new_owner_id: d.ownerId, p_fingerprint: fingerprint });
}

/** What reassigning Sl No from..to of the Leads list (its filters and sort) would do. Changes nothing. Admin only. */
export async function previewLeadRangeReassign(input: unknown) {
  return runAction(["admin"], rangeSchema, input, async (d, { supabase }) => {
    const { data, error } = await reassignRangeRpc(supabase, d, undefined);
    if (error) return dbError(error);
    return { ok: true, data: data as unknown as RangeReassignPreview };
  });
}

/** Reassigns the range, only if it still holds the leads the preview's fingerprint was taken from. Admin only. */
export async function reassignLeadRange(input: unknown) {
  return runAction(["admin"], rangeSchema.extend({ fingerprint: z.string().regex(/^[0-9a-f]{32}$/) }), input, async (d, { supabase }) => {
    const { data, error } = await reassignRangeRpc(supabase, d, d.fingerprint);
    if (error) return dbError(error);
    return { ok: true, data: data as unknown as RangeReassignResult };
  });
}

export async function setLeadArchived(input: unknown) {
  return runAction(["admin"], z.object({ id: z.uuid(), archived: z.boolean() }), input, async (d, { supabase }) => {
    const { data, error } = await supabase
      .from("leads")
      .update({ archived_at: d.archived ? new Date().toISOString() : null })
      .eq("id", d.id)
      .select("id")
      .maybeSingle();
    if (error) return dbError(error);
    if (!data) return dbError({ message: "not_found" });
    return { ok: true, data: undefined };
  });
}

export async function addNote(input: unknown) {
  return runAction([...LEAD_ROLES], noteSchema, input, async (d, { supabase, profile }) => {
    const { error } = await supabase.from("lead_activities").insert({ lead_id: d.leadId, type: "note", body: d.body, actor_id: profile.id });
    if (error) return dbError(error);
    return { ok: true, data: undefined };
  });
}

export async function correctNote(input: unknown) {
  return runAction([...LEAD_ROLES], noteCorrectionSchema, input, async (d, { supabase }) => {
    const { error } = await supabase.rpc("correct_note", { p_note_id: d.noteId, p_body: d.body });
    if (error) return dbError(error);
    return { ok: true, data: undefined };
  });
}
