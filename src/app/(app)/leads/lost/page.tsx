import type { Metadata } from "next";
import { LeadsView } from "@/components/leads/leads-view";
import { requireFeature } from "@/lib/auth";
import { getCachedNicheOptions } from "@/lib/niches-cache";
import { initialLeads } from "@/server/initial-data";

export const metadata: Metadata = { title: "Lost leads" };

/** Projects companies (Star Gardens): leads in a lost stage. */
export default async function LostLeadsPage({ searchParams }: PageProps<"/leads/lost">) {
  const profile = await requireFeature("projects", ["admin", "sales"]); // authorize before reading the company's niche cache
  const initial = initialLeads(profile, await searchParams, "lost");
  const niches = await getCachedNicheOptions(profile.company.id).catch(() => []);
  return <LeadsView initialNiches={niches} initial={initial} outcome="lost" />;
}
