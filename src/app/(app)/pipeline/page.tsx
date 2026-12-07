import type { Metadata } from "next";
import { Suspense } from "react";
import { ListSkeleton } from "@/components/common/states";
import { PipelineView } from "@/components/pipeline/pipeline-view";
import { requireProfile } from "@/lib/auth";

export const metadata: Metadata = { title: "Pipeline" };

export default async function PipelinePage() {
  // The database scopes the rows too: admin sees the company, sales only their own leads.
  await requireProfile(["admin", "sales"]);
  return (
    <Suspense fallback={<ListSkeleton rows={8} />}>
      <PipelineView />
    </Suspense>
  );
}
