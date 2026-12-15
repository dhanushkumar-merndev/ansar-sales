"use client";

import { useMemo } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { EChart, GRID, useChartTheme } from "@/components/charts/chart";
import type { ChartClick } from "@/components/charts/echart-core";
import { ErrorState, ListSkeleton } from "@/components/common/states";
import { ChartCard } from "@/components/dashboard/widgets";
import { useProfile } from "@/components/providers/profile-provider";
import { Button } from "@/components/ui/button";
import { useLiveQuery } from "@/hooks/use-live-query";
import { createClient } from "@/lib/supabase/client";
import { formatCount } from "@/lib/format";
import { PROJECT_STEP_HEX, STEP_HEX, STEP_LABELS, type PipelineStep, type PipelineSummary } from "@/lib/pipeline";

/** One bar of the journey: a step, or (projects module) a project phase category. */
export type JourneyBar = { key: string; label: string; value: number; color: string; step: PipelineStep; projectStep?: string };

/**
 * The journey in order. Projects module: Qualified → Proposal → Follow Up → Closing → each project phase category
 * (one "In project" bar while there are none) → Lost. Otherwise: New → Contacted → Follow Up → Qualified → Lost.
 */
export function journeyBars(s: PipelineSummary, withProjects: boolean): JourneyBar[] {
  const bar = (step: PipelineStep): JourneyBar => ({ key: step, label: STEP_LABELS[step], value: s.steps[step] ?? 0, color: STEP_HEX[step], step });
  const bars = withProjects
    ? [bar("qualified"), bar("proposal"), bar("follow_up"), bar("closing")]
    : [bar("new"), bar("contacted"), bar("follow_up"), bar("qualified")];
  if (withProjects && s.project_steps.length) {
    s.project_steps.forEach((p, i) => bars.push({
      key: `project:${p.step}`, label: `Project · ${p.step}`, value: p.count,
      color: PROJECT_STEP_HEX[Math.min(i, PROJECT_STEP_HEX.length - 1)], step: "project", projectStep: p.step,
    }));
  } else if (withProjects) {
    bars.push(bar("project"));
  }
  bars.push(bar("lost"));
  return bars;
}

/** Horizontal bars, one per step in journey order; clicking a bar opens that step's leads. */
export function JourneyChart({ bars, onPick, height }: { bars: JourneyBar[]; onPick?: (bar: JourneyBar) => void; height?: number }) {
  const ct = useChartTheme();
  const total = bars.reduce((n, b) => n + b.value, 0);
  const option = useMemo(() => ({
    grid: { ...GRID, right: 48 },
    tooltip: {
      ...ct.tooltip, trigger: "item",
      formatter: (p: { name: string; value: number }) =>
        `${p.name}: <b>${formatCount(p.value)}</b>${total ? ` · ${Math.round((p.value / total) * 100)}%` : ""}`,
    },
    xAxis: { type: "value", minInterval: 1, ...ct.axis },
    yAxis: { type: "category", data: bars.map((b) => b.label), inverse: true, ...ct.axis, splitLine: { show: false } },
    series: [{
      type: "bar", barMaxWidth: 22,
      label: { show: true, position: "right", color: ct.muted, fontSize: 11, formatter: (p: { value: number }) => formatCount(p.value) },
      data: bars.map((b) => ({ value: b.value, itemStyle: { color: b.color, borderRadius: [0, 4, 4, 0] } })),
    }],
  }), [bars, total, ct]);
  if (total === 0) return <p className="py-10 text-center text-sm text-muted-foreground">No leads yet.</p>;
  return (
    <EChart
      option={option}
      height={height ?? Math.max(200, bars.length * 34)}
      ariaLabel={`Lead journey: ${bars.map((b) => `${b.label} ${b.value}`).join(", ")}`}
      onItemClick={onPick ? (c: ChartClick) => { const b = bars[c.dataIndex]; if (b) onPick(b); } : undefined}
    />
  );
}

/** Dashboard card: the whole journey in one graph; a bar opens the Pipeline page filtered to it. */
export function PipelineCard() {
  const profile = useProfile();
  const router = useRouter();
  const withProjects = profile.features.includes("projects");
  const { data, error, refetch } = useLiveQuery({
    queryKey: `pipeline-summary:${profile.id}:`,
    fetcher: async (signal) => {
      const { data: d, error: e } = await createClient().rpc("pipeline_summary", {}).abortSignal(signal);
      if (e) throw e;
      return d as unknown as PipelineSummary;
    },
    tables: ["leads", "follow_ups", "pipeline_stages", ...(withProjects ? ["projects", "project_phases"] : [])],
    keep: true,
  });
  const bars = useMemo(() => (data ? journeyBars(data, withProjects) : []), [data, withProjects]);
  return (
    <ChartCard
      title="Pipeline"
      description={`Every active lead by where it is now${withProjects ? ", projects by current phase" : ""}`}
      action={<Button asChild variant="ghost" size="sm"><Link href="/pipeline">Open <ArrowRight /></Link></Button>}
    >
      {error && !data ? <ErrorState message={error} onRetry={refetch} /> : data ? (
        <JourneyChart
          bars={bars}
          onPick={(b) => router.push(`/pipeline?step=${b.step}${b.projectStep ? `&pstep=${encodeURIComponent(b.projectStep)}` : ""}`)}
        />
      ) : <ListSkeleton rows={5} />}
    </ChartCard>
  );
}
