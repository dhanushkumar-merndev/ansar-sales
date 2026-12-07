import "server-only";
import type { createClient } from "@/lib/supabase/server";

/** Whether a stage is one of the company's "lost" stages (RLS: only the user's company's stages are visible). */
export async function isLostStage(supabase: Awaited<ReturnType<typeof createClient>>, stageId: string) {
  const { data } = await supabase.from("pipeline_stages").select("kind").eq("id", stageId).maybeSingle();
  return data?.kind === "lost";
}
