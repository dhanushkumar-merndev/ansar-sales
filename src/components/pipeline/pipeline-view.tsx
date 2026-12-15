"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { CalendarClock, ChartColumn, ChartPie, ChevronRight, Eye, FolderKanban, Info, Route, Search, StickyNote, UserRound, X } from "lucide-react";
import { toast } from "sonner";
import { usePreloadCharts } from "@/components/charts/chart";
import { DataPagination } from "@/components/common/data-pagination";
import { EmptyState, ErrorState, FetchingIndicator, ListSkeleton } from "@/components/common/states";
import { ChartCard, Donut } from "@/components/dashboard/widgets";
import { CallButton, WhatsAppButton } from "@/components/leads/call-button";
import { NoteBody, NoteMeta, useLeadNotes } from "@/components/leads/call-notes";
import { StaffSelect } from "@/components/leads/staff-select";
import { PipelineBoard } from "@/components/pipeline/pipeline-board";
import { JourneyChart, journeyBars, type JourneyBar } from "@/components/pipeline/pipeline-chart";
import { useProfile } from "@/components/providers/profile-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useLiveQuery } from "@/hooks/use-live-query";
import { useUrlSearch } from "@/hooks/use-url-search";
import { useUrlState } from "@/hooks/use-url-state";
import { formatCount } from "@/lib/format";
import { lastPage, parsePaging } from "@/lib/pagination";
import { can } from "@/lib/permissions";
import {
  isPipelineStep, journeySteps, LOST_REASONS, lostReasonLabel, STEP_BADGE, STEP_HEX, STEP_LABELS,
  type BoardColumn, type PipelineItem, type PipelineStep, type PipelineSummary,
} from "@/lib/pipeline";
import { createClient } from "@/lib/supabase/client";
import { formatDateTime, formatRelative } from "@/lib/time";
import { cn } from "@/lib/utils";
import { toggleLeadPipeline } from "@/server/actions/stars";

const LOST_COLORS = ["#f87171", "#fb923c", "#fbbf24", "#f472b6", "#a78bfa", "#94a3b8", "#64748b"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function fetchSummary(owner: string | null, signal: AbortSignal) {
  const { data, error } = await createClient().rpc("pipeline_summary", { p_owner_id: owner }).abortSignal(signal);
  if (error) throw error;
  return data as unknown as PipelineSummary;
}

type Query = { step: PipelineStep | null; reason: string | null; projectStep: string | null; q: string; owner: string | null; page: number; pageSize: number; offset: number };

async function fetchPage(p: Query, signal: AbortSignal) {
  const { data, error } = await createClient().rpc("list_pipeline", {
    p_step: p.step, p_lost_reason: p.reason, p_project_step: p.projectStep, p_search: p.q || null,
    p_owner_id: p.owner, p_limit: p.pageSize, p_offset: p.offset,
  }).abortSignal(signal);
  if (error) throw error;
  return data as unknown as { items: PipelineItem[]; total: number };
}

/** Admin's (and Sales' own) view of where every lead is, with a graph of the whole journey. */
export function PipelineView() {
  const profile = useProfile();
  const isAdmin = profile.roles.includes("admin");
  const withProjects = profile.features.includes("projects");
  const { params, set } = useUrlState();
  const { q, input, setInput } = useUrlSearch();
  usePreloadCharts();

  const rawStep = params.get("step");
  const rawReason = params.get("reason");
  const rawOwner = params.get("owner");
  const query: Query = {
    step: isPipelineStep(rawStep) ? rawStep : null,
    reason: rawReason && (rawReason === "none" || rawReason in LOST_REASONS) ? rawReason : null,
    projectStep: params.get("pstep")?.slice(0, 60) || null,
    q,
    owner: isAdmin && rawOwner && UUID_RE.test(rawOwner) ? rawOwner : null,
    ...parsePaging(params),
  };
  const tables = useMemo(
    () => ["leads", "follow_ups", "pipeline_stages", ...(withProjects ? ["projects", "project_phases"] : [])],
    [withProjects],
  );

  const summary = useLiveQuery({
    queryKey: `pipeline-summary:${profile.id}:${query.owner ?? ""}`,
    fetcher: (s) => fetchSummary(query.owner, s),
    tables,
    keep: true,
    pollMs: 60_000,
  });
  const list = useLiveQuery({
    queryKey: `pipeline-list:${profile.id}:${JSON.stringify(query)}`,
    fetcher: (s) => fetchPage(query, s),
    tables,
    keep: true,
    pollMs: 60_000,
  });

  // A filter change (or archive) that leaves the page past the end goes back to the last page.
  useEffect(() => {
    if (list.data && list.data.items.length === 0 && list.data.total > 0 && query.page > 1) {
      set({ page: String(lastPage(list.data.total, query.pageSize)) }, { replace: true });
    }
  }, [list.data, query.page, query.pageSize, set]);

  const bars = useMemo(() => (summary.data ? journeyBars(summary.data, withProjects) : []), [summary.data, withProjects]);
  const pickBar = useCallback((b: JourneyBar) => {
    set({ step: b.step, pstep: b.projectStep ?? null, reason: null });
  }, [set]);
  const lostItems = useMemo(
    () => (summary.data?.lost_reasons ?? []).map((r, i) => ({ name: lostReasonLabel(r.reason === "none" ? null : r.reason), value: r.count, color: LOST_COLORS[i % LOST_COLORS.length] })),
    [summary.data],
  );
  const steps: PipelineStep[] = [...journeySteps(withProjects), "lost"];
  const filtered = !!(query.step || query.reason || query.projectStep || query.q || query.owner);

  // The lead whose details are open: a bottom drawer on phones (tap a row), a popup on tablets and laptops (View). The last one is kept while it closes,
  // and a live refresh of the list updates what the drawer shows.
  const [drawer, setDrawer] = useState<{ lead: PipelineItem; open: boolean } | null>(null);
  const [chartOpen, setChartOpen] = useState<"journey" | "lost" | null>(null);
  const isPhone = useIsPhone();
  const drawerLead = drawer ? (list.data?.items.find((l) => l.id === drawer.lead.id) ?? drawer.lead) : null;
  // Board "View all": filter the list to that column and bring it into view.
  const listTop = useRef<HTMLDivElement>(null);
  const showColumn = useCallback((c: BoardColumn) => {
    set({ step: c, reason: null, pstep: null });
    listTop.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [set]);

  return (
    <>
      {/* Like PageHeader, but the owner picker stays on the title's row and the description is behind the ⓘ button. */}
      <div className="mb-5 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h1 className="text-xl font-semibold tracking-tight md:text-2xl">Pipeline</h1>
            <PipelineInfo withProjects={withProjects} />
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <FetchingIndicator show={(summary.isFetching && !summary.isInitialLoading) || (list.isFetching && !list.isInitialLoading)} />
          {isAdmin ? (
            <StaffSelect
              value={query.owner}
              onChange={(v) => set({ owner: v })}
              allowAny
              anyLabel="Everyone"
              ariaLabel="Whose leads"
              className="w-[150px] sm:w-[180px]"
            />
          ) : null}
        </div>
      </div>

      <div className="space-y-5">
        {withProjects ? (
          <PipelineBoard owner={query.owner} showOwner={isAdmin} onOpen={(l) => setDrawer({ lead: l, open: true })} onShowAll={showColumn} />
        ) : summary.error && !summary.data ? <ErrorState message={summary.error} onRetry={summary.refetch} /> : (
          <>
          {/* Phones: two buttons that open each chart in a popup, so the list starts near the top. */}
          <div className="grid grid-cols-2 gap-2 sm:hidden">
            <ChartButton
              icon={<ChartColumn className="size-4 text-violet-300" />}
              label="Journey"
              hint={summary.data ? `${formatCount(summary.data.total)} leads` : "…"}
              onClick={() => setChartOpen("journey")}
            />
            <ChartButton
              icon={<ChartPie className="size-4 text-red-300" />}
              label="Why lost"
              hint={summary.data ? `${formatCount(summary.data.steps.lost)} lost` : "…"}
              onClick={() => setChartOpen("lost")}
            />
          </div>
          <Dialog open={chartOpen !== null} onOpenChange={(o) => { if (!o) setChartOpen(null); }}>
            <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>{chartOpen === "lost" ? "Why leads were lost" : "Journey"}</DialogTitle>
                <DialogDescription>
                  {chartOpen === "lost"
                    ? "Current lost leads by the reason picked."
                    : `All active leads by where they are now${withProjects ? ", projects by their current phase" : ""}. Tap a bar to list them.`}
                </DialogDescription>
              </DialogHeader>
              {!summary.data ? <ListSkeleton rows={4} /> : chartOpen === "lost" ? (
                <Donut items={lostItems} totalLabel="lost" size={180} />
              ) : (
                <JourneyChart bars={bars} onPick={(b) => { pickBar(b); setChartOpen(null); }} />
              )}
            </DialogContent>
          </Dialog>
          {!isPhone ? <div className="grid gap-5 max-sm:hidden lg:grid-cols-3">
            <ChartCard
              className="lg:col-span-2"
              title="Journey"
              description={`All active leads by where they are now${withProjects ? ", projects by their current phase" : ""}. Click a bar to list them.`}
            >
              {summary.data ? <JourneyChart bars={bars} onPick={pickBar} /> : <ListSkeleton rows={5} />}
            </ChartCard>
            <ChartCard title="Why leads were lost" description="Current lost leads by reason">
              {summary.data ? <Donut items={lostItems} totalLabel="lost" size={160} /> : <ListSkeleton rows={4} />}
            </ChartCard>
          </div> : null}
          </>
        )}

        <div ref={listTop} className="-mx-1 flex scroll-mt-20 items-center gap-2 overflow-x-auto px-1 pb-1 [scrollbar-width:none] sm:flex-wrap sm:overflow-visible sm:pb-0">
          <StepChip label="All" count={summary.data?.total} active={!query.step} onClick={() => set({ step: null, reason: null, pstep: null })} />
          {steps.map((s) => (
            <StepChip
              key={s}
              label={STEP_LABELS[s]}
              color={STEP_HEX[s]}
              count={summary.data?.steps[s]}
              active={query.step === s}
              onClick={() => set({ step: query.step === s ? null : s, reason: null, pstep: null })}
            />
          ))}
        </div>
        {query.step === "lost" && summary.data?.lost_reasons.length ? (
          <div className="flex flex-wrap items-center gap-2 pl-1">
            <span className="text-xs text-muted-foreground">Reason:</span>
            {summary.data.lost_reasons.map((r) => (
              <StepChip
                key={r.reason}
                small
                label={lostReasonLabel(r.reason === "none" ? null : r.reason)}
                count={r.count}
                active={query.reason === r.reason}
                onClick={() => set({ reason: query.reason === r.reason ? null : r.reason })}
              />
            ))}
          </div>
        ) : null}
        {query.step === "project" && summary.data?.project_steps.length ? (
          <div className="flex flex-wrap items-center gap-2 pl-1">
            <span className="text-xs text-muted-foreground">Phase:</span>
            {summary.data.project_steps.map((p) => (
              <StepChip
                key={p.step}
                small
                label={p.step}
                count={p.count}
                active={query.projectStep === p.step}
                onClick={() => set({ pstep: query.projectStep === p.step ? null : p.step })}
              />
            ))}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1 sm:max-w-sm">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              placeholder="Search name or phone"
              className="h-9 rounded-xl border-white/[0.1] bg-card/60 pl-9"
              value={input}
              maxLength={100}
              onChange={(e) => setInput(e.target.value)}
              aria-label="Search the pipeline"
            />
          </div>
          {filtered ? (
            <Button variant="ghost" size="sm" onClick={() => { setInput(""); set({ step: null, reason: null, pstep: null, q: null, owner: null }); }}>
              <X /> Clear
            </Button>
          ) : null}
        </div>

        {list.error && !list.data ? <ErrorState message={list.error} onRetry={list.refetch} /> : !list.data ? <ListSkeleton rows={8} /> : list.data.items.length === 0 ? (
          <EmptyState
            title={filtered ? "No leads match" : withProjects ? "No leads on the pipeline yet" : "No leads yet"}
            description={filtered
              ? "Try another step or clear the filters."
              : withProjects
                ? "Tap the pipeline button next to a lead's star on the Leads page to add it here."
                : "New leads show up here as they come in."}
          />
        ) : (
          <>
            <ul className={cn("hidden divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] bg-card/40 sm:block", list.isFetching && "opacity-80")} aria-busy={list.isFetching}>
              {list.data.items.map((l) => (
                <PipelineRow key={l.id} lead={l} showOwner={isAdmin} withProjects={withProjects} onOpen={() => setDrawer({ lead: l, open: true })} />
              ))}
            </ul>
            {/* Phones: a compact list like a phone's call log; tap a lead for everything, or call right away. */}
            <JourneyLegend withProjects={withProjects} />
            <ul className={cn("-mx-1 divide-y divide-white/[0.06] sm:hidden", list.isFetching && "opacity-80")} aria-busy={list.isFetching}>
              {list.data.items.map((l) => (
                <CompactRow key={l.id} lead={l} showOwner={isAdmin} withProjects={withProjects} onOpen={() => setDrawer({ lead: l, open: true })} />
              ))}
            </ul>
          </>
        )}
        {list.data && list.data.total > 0 ? (
          <DataPagination
            page={query.page}
            pageSize={query.pageSize}
            total={list.data.total}
            onPageChange={(p) => set({ page: String(p) })}
            onPageSizeChange={(n) => set({ pageSize: String(n) })}
            disabled={list.isFetching}
          />
        ) : null}
      </div>
      <LeadDrawer
        lead={drawerLead}
        open={!!drawer?.open}
        onClose={() => setDrawer((d) => (d ? { ...d, open: false } : d))}
        showOwner={isAdmin}
        withProjects={withProjects}
        onRemoved={() => { setDrawer((d) => (d ? { ...d, open: false } : d)); list.refetch(); summary.refetch(); }}
      />
    </>
  );
}

/** The ⓘ next to the title: how the page works, on tap or click (phones too). */
function PipelineInfo({ withProjects }: { withProjects: boolean }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon-sm" className="size-7 rounded-full text-muted-foreground hover:text-foreground" aria-label="How the pipeline works">
          <Info />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(22rem,calc(100vw-2rem))] text-sm leading-relaxed">
        {withProjects ? (
          <div className="space-y-2">
            <p className="font-medium">New → Contacted → Qualified → Proposal sent → Follow up → Closing (won or in project), or Lost.</p>
            <p className="text-muted-foreground">The board follows each lead&apos;s status. Drag a card (or use its ⋯ menu) to change the status; Closing sets Won.</p>
            <p className="text-muted-foreground">Only leads added with the pipeline button on the Leads page (and leads with a project) are here.</p>
          </div>
        ) : (
          <p className="text-muted-foreground">Where every lead is: New → Contacted → Follow Up → Qualified, or Lost with the reason.</p>
        )}
      </PopoverContent>
    </Popover>
  );
}

// Same width as Tailwind's `sm` (640px), where the phone layout ends. Charts hidden by CSS are not drawn at all on phones.
const PHONE_QUERY = "(max-width: 639px)";
function subscribePhone(onChange: () => void) {
  const mql = window.matchMedia(PHONE_QUERY);
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
}
function useIsPhone() {
  return useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE_QUERY).matches, () => false);
}

function ChartButton({ icon, label, hint, onClick }: { icon: React.ReactNode; label: string; hint: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-2.5 rounded-xl border border-white/[0.1] bg-card/60 px-3 py-2.5 text-left active:bg-white/[0.06]"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-white/[0.06]">{icon}</span>
      <span className="min-w-0">
        <span className="block text-sm font-medium">{label}</span>
        <span className="block truncate text-[11px] text-muted-foreground tabular-nums">{hint}</span>
      </span>
      <ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}

function StepChip({ label, count, active, onClick, color, small }: {
  label: string; count?: number; active: boolean; onClick: () => void; color?: string; small?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border font-medium whitespace-nowrap transition-colors",
        small ? "px-2.5 py-0.5 text-xs" : "px-3 py-1 text-sm",
        active ? "border-white/40 bg-white/10 text-foreground" : "border-white/[0.1] text-muted-foreground hover:bg-white/[0.04]",
      )}
    >
      {color ? <span className="size-2 rounded-full" style={{ background: color }} aria-hidden /> : null}
      {label}
      <span className="tabular-nums opacity-70">{count === undefined ? "…" : formatCount(count)}</span>
    </button>
  );
}

/** Dots for the journey so far; a lost lead ends in a red cross. */
function JourneyTrack({ step, withProjects, compact }: { step: PipelineStep; withProjects: boolean; compact?: boolean }) {
  const track = journeySteps(withProjects);
  const reached = step === "lost" ? -1 : track.indexOf(step);
  return (
    <ol className="flex shrink-0 items-center" aria-label={`Journey: ${STEP_LABELS[step]}`}>
      {track.map((s, i) => {
        const done = i <= reached;
        return (
          <li key={s} className="flex items-center">
            {i > 0 ? <span className={cn("h-px", compact ? "w-3" : "w-4 sm:w-6", done ? "bg-white/40" : "bg-white/10")} aria-hidden /> : null}
            <span
              title={STEP_LABELS[s]}
              className={cn("block rounded-full border", compact ? "size-2" : "size-2.5")}
              style={done
                ? { background: STEP_HEX[s], borderColor: STEP_HEX[s], boxShadow: i === reached ? `0 0 0 3px ${STEP_HEX[s]}40` : undefined }
                : { borderColor: "rgba(255,255,255,0.2)" }}
            />
          </li>
        );
      })}
      {step === "lost" ? (
        <li className="flex items-center">
          <span className={cn("h-px bg-red-400/40", compact ? "w-3" : "w-4 sm:w-6")} aria-hidden />
          <X className={cn("text-red-400", compact ? "size-3" : "size-3.5")} aria-hidden />
        </li>
      ) : null}
    </ol>
  );
}

function PipelineRow({ lead: l, showOwner, withProjects, onOpen }: { lead: PipelineItem; showOwner: boolean; withProjects: boolean; onOpen: () => void }) {
  const profile = useProfile();
  const openProject = !!l.project && can.useProjects(profile.roles);
  return (
    <li className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1.3fr)_auto_minmax(0,1.6fr)_auto_auto] sm:items-center sm:gap-4">
      <div className="min-w-0">
        <Link href={`/leads/${l.id}`} className="block truncate font-medium hover:underline">{l.name}</Link>
        <p className="truncate text-xs text-muted-foreground">
          {[l.phone, showOwner ? l.owner.display_name : null].filter(Boolean).join(" · ")}
        </p>
      </div>
      <JourneyTrack step={l.step} withProjects={withProjects} />
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm">
        <Badge variant="outline" className={STEP_BADGE[l.step]}>{STEP_LABELS[l.step]}</Badge>
        {l.step === "lost" ? (
          <span className="min-w-0 truncate text-red-300/90" title={l.lost_note ?? undefined}>
            {lostReasonLabel(l.lost_reason)}{l.lost_note ? <span className="text-muted-foreground"> — {l.lost_note}</span> : null}
          </span>
        ) : l.project ? (
          openProject ? (
            <Link href={`/projects/${l.project.id}`} className="inline-flex min-w-0 items-center gap-1 truncate hover:underline">
              <FolderKanban className="size-3.5 shrink-0 text-emerald-400" aria-hidden />
              <ProjectText p={l.project} />
            </Link>
          ) : (
            <span className="inline-flex min-w-0 items-center gap-1 truncate"><FolderKanban className="size-3.5 shrink-0 text-emerald-400" aria-hidden /><ProjectText p={l.project} /></span>
          )
        ) : l.next_follow_up ? (
          <span className={cn("inline-flex items-center gap-1 text-xs", new Date(l.next_follow_up) < new Date() ? "text-red-300" : "text-muted-foreground")}>
            <CalendarClock className="size-3.5" aria-hidden />
            {new Date(l.next_follow_up) < new Date() ? "Overdue · " : ""}{formatDateTime(l.next_follow_up)}
          </span>
        ) : l.stage ? (
          <span className="text-xs text-muted-foreground">Stage: {l.stage.name}</span>
        ) : null}
      </div>
      <span className="text-xs text-muted-foreground sm:text-right" title={formatDateTime(l.updated_at)}>{formatRelative(l.updated_at)}</span>
      <Button variant="outline" size="sm" onClick={onOpen} aria-label={`View ${l.name}`} title="Details and notes">
        <Eye /> View
      </Button>
    </li>
  );
}

/** Phones: what the dots mean, once above the list. */
function JourneyLegend({ withProjects }: { withProjects: boolean }) {
  const track = journeySteps(withProjects);
  return (
    // Pinned under the top bar (h-14) while the list scrolls; wraps so every step is visible.
    <div
      className="sticky top-14 z-[5] -mx-4 flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-white/[0.06] bg-background/90 px-4 py-2 text-[11px] text-muted-foreground backdrop-blur-md sm:hidden"
      aria-hidden
    >
      {track.map((s) => (
        <span key={s} className="inline-flex items-center gap-1 whitespace-nowrap">
          <span className="size-2 rounded-full" style={{ background: STEP_HEX[s] }} />
          {STEP_LABELS[s]}
        </span>
      ))}
      <span className="inline-flex items-center gap-1 whitespace-nowrap">
        <X className="size-3 text-red-400" /> Lost
      </span>
    </div>
  );
}

/** The drawer's journey: every step named under its dot; done steps filled, the current one ringed. */
function LabelledJourney({ step, withProjects }: { step: PipelineStep; withProjects: boolean }) {
  const track = journeySteps(withProjects);
  const lost = step === "lost";
  const reached = lost ? -1 : track.indexOf(step);
  const steps: PipelineStep[] = lost ? [...track, "lost"] : track;
  return (
    <div className="rounded-xl border border-white/[0.08] bg-card/40 p-3">
      <p className="mb-3 text-xs text-muted-foreground">
        Now: <span className="font-medium" style={{ color: STEP_HEX[step] }}>{STEP_LABELS[step]}</span>
        {lost ? " (left the journey)" : reached < track.length - 1 ? ` · next: ${STEP_LABELS[track[reached + 1]]}` : ""}
      </p>
      <ol className="grid" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }} aria-label={`Journey: ${STEP_LABELS[step]}`}>
        {steps.map((s, i) => {
          const isLost = s === "lost";
          const done = isLost || i <= reached;
          const current = isLost || i === reached;
          const hex = STEP_HEX[s];
          return (
            <li key={s} className="relative flex flex-col items-center gap-1.5 text-center">
              {i > 0 ? (
                <span
                  className={cn("absolute top-[7px] right-1/2 h-px w-full", isLost ? "bg-red-400/40" : done ? "bg-white/40" : "bg-white/10")}
                  aria-hidden
                />
              ) : null}
              {isLost ? (
                <X className="relative size-4 text-red-400" aria-hidden />
              ) : (
                <span
                  className="relative block size-4 rounded-full border-2"
                  style={done
                    ? { background: hex, borderColor: hex, boxShadow: current ? `0 0 0 4px ${hex}40` : undefined }
                    : { borderColor: "rgba(255,255,255,0.25)", background: "var(--popover)" }}
                  aria-hidden
                />
              )}
              <span
                className={cn("text-[11px] leading-tight", current ? "font-semibold" : done ? "text-foreground/80" : "text-muted-foreground/60")}
                style={current ? { color: hex } : undefined}
              >
                {STEP_LABELS[s]}
                {current ? <span className="sr-only"> (now)</span> : null}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

const isOverdue = (at: string | null) => !!at && new Date(at) < new Date();

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (parts.slice(0, 2).map((w) => [...w][0]).join("") || "?").toUpperCase();
}

function LeadAvatar({ lead, size = "md" }: { lead: PipelineItem; size?: "md" | "lg" }) {
  const hex = STEP_HEX[lead.step];
  return (
    <span
      aria-hidden
      className={cn(
        "grid shrink-0 place-items-center rounded-full font-semibold",
        size === "lg" ? "size-14 text-lg" : "size-10 text-sm",
      )}
      style={{ background: `${hex}26`, color: hex, boxShadow: `inset 0 0 0 1px ${hex}55` }}
    >
      {initials(lead.name)}
    </span>
  );
}

/** One short line under the name: what matters most for this step. */
function compactDetail(l: PipelineItem): { text: string; urgent?: boolean } {
  if (l.step === "lost") return { text: lostReasonLabel(l.lost_reason) };
  if (l.project) return { text: [l.project.code, l.project.step].filter(Boolean).join(" · ") };
  if (l.next_follow_up) {
    const overdue = isOverdue(l.next_follow_up);
    return { text: `${overdue ? "Overdue · " : ""}${formatDateTime(l.next_follow_up)}`, urgent: overdue };
  }
  return { text: l.phone ?? (l.stage ? l.stage.name : "") };
}

function CompactRow({ lead: l, showOwner, withProjects, onOpen }: { lead: PipelineItem; showOwner: boolean; withProjects: boolean; onOpen: () => void }) {
  const detail = compactDetail(l);
  return (
    <li className="flex items-center gap-1">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-1 py-2.5 text-left active:bg-white/[0.05]"
        aria-label={`${l.name}, ${STEP_LABELS[l.step]}. Show details`}
      >
        <LeadAvatar lead={l} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="truncate font-medium">{l.name}</span>
            <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">{formatRelative(l.updated_at)}</span>
          </span>
          <span className="mt-1 flex min-w-0 items-center gap-2 text-xs">
            <JourneyTrack step={l.step} withProjects={withProjects} compact />
            <span className="shrink-0 font-medium" style={{ color: STEP_HEX[l.step] }}>{STEP_LABELS[l.step]}</span>
          </span>
          {detail.text || showOwner ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px]">
              {detail.text ? (
                <span className={cn("min-w-0 truncate", detail.urgent ? "text-red-300" : "text-muted-foreground")}>
                  {detail.urgent ? <CalendarClock className="mr-1 inline size-3 align-[-2px]" aria-hidden /> : null}{detail.text}
                </span>
              ) : null}
              {showOwner ? <span className="shrink-0 text-muted-foreground/70">{detail.text ? "· " : ""}{l.owner.display_name}</span> : null}
            </span>
          ) : null}
        </span>
      </button>
      {l.phone ? (
        <CallButton
          leadId={l.id}
          phone={l.phone}
          leadName={l.name}
          iconOnly
          variant="ghost"
          size="icon-sm"
          className="size-10 shrink-0 rounded-full text-emerald-400 hover:bg-emerald-400/10 hover:text-emerald-300"
        />
      ) : null}
    </li>
  );
}

/** Phones: everything about one lead in a bottom drawer, with Call / WhatsApp / Open. */
/** Phones: everything about one lead in a bottom drawer; tablets and laptops: the same in a centred popup. */
function LeadDrawer({ lead: l, open, onClose, showOwner, withProjects, onRemoved }: {
  lead: PipelineItem | null; open: boolean; onClose: () => void; showOwner: boolean; withProjects: boolean; onRemoved: () => void;
}) {
  const profile = useProfile();
  const isPhone = useIsPhone();
  const body = l ? (
    <DrawerBody lead={l} showOwner={showOwner} withProjects={withProjects} openProject={!!l.project && can.useProjects(profile.roles)} handle={isPhone} onRemoved={onRemoved} />
  ) : null;
  const onOpenChange = (o: boolean) => { if (!o) onClose(); };
  if (isPhone) {
    return (
      <Sheet open={open && !!l} onOpenChange={onOpenChange}>
        <SheetContent side="bottom" className="max-h-[88svh] gap-0 rounded-t-2xl border-white/[0.1] p-0">{body}</SheetContent>
      </Sheet>
    );
  }
  return (
    <Dialog open={open && !!l} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(85svh,52rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">{body}</DialogContent>
    </Dialog>
  );
}

function DrawerBody({ lead: l, showOwner, withProjects, openProject, handle, onRemoved }: {
  lead: PipelineItem; showOwner: boolean; withProjects: boolean; openProject: boolean; handle: boolean; onRemoved: () => void;
}) {
  const [removing, setRemoving] = useState(false);
  // Projects module: a lead is here because someone added it; a lead with a project stays regardless.
  const removable = withProjects && !l.project;
  const remove = async () => {
    setRemoving(true);
    const r = await toggleLeadPipeline({ id: l.id, on: false });
    setRemoving(false);
    if (!r.ok) { toast.error(r.error); return; }
    toast.success(`${l.name} taken off the pipeline`);
    onRemoved();
  };
  const overdue = isOverdue(l.next_follow_up);
  const rows: [string, React.ReactNode][] = [];
  if (l.stage) {
    rows.push(["Stage", (
      <span key="s" className="inline-flex items-center gap-1.5">
        <span className="size-2 rounded-full" style={{ background: l.stage.color }} aria-hidden />{l.stage.name}
      </span>
    )]);
  }
  if (l.step === "lost") {
    rows.push(["Lost reason", <span key="r" className="text-red-300">{lostReasonLabel(l.lost_reason)}</span>]);
    if (l.lost_note) rows.push(["Note", <span key="n" className="whitespace-pre-wrap">{l.lost_note}</span>]);
  }
  if (l.next_follow_up) {
    rows.push(["Next follow-up", (
      <span key="f" className={cn("inline-flex items-center gap-1.5", overdue && "text-red-300")}>
        <CalendarClock className="size-3.5" aria-hidden />{overdue ? "Overdue · " : ""}{formatDateTime(l.next_follow_up)}
      </span>
    )]);
  }
  if (showOwner) rows.push(["Owner", <span key="o" className="inline-flex items-center gap-1.5"><UserRound className="size-3.5 text-muted-foreground" aria-hidden />{l.owner.display_name}</span>]);
  if (l.handoff_at) rows.push(["Handed to admins", formatDateTime(l.handoff_at)]);
  rows.push(["Added", formatDateTime(l.created_at)]);
  rows.push(["Last activity", <span key="u" title={formatDateTime(l.updated_at)}>{formatRelative(l.updated_at)} · {formatDateTime(l.updated_at)}</span>]);

  const p = l.project;
  const pct = p && p.total ? Math.round((p.done / p.total) * 100) : null;

  return (
    <>
      {handle ? <div className="mx-auto mt-2.5 h-1.5 w-10 shrink-0 rounded-full bg-white/20" aria-hidden /> : null}
      <SheetHeader className="flex-row items-center gap-3 px-4 pt-3 pb-2 pr-12 text-left">
        <LeadAvatar lead={l} size="lg" />
        <div className="min-w-0">
          <SheetTitle className="truncate text-lg">{l.name}</SheetTitle>
          <SheetDescription className="truncate tabular-nums">{l.phone ?? "No phone number"}</SheetDescription>
        </div>
      </SheetHeader>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 pb-4 [scrollbar-width:thin]">
        <LabelledJourney step={l.step} withProjects={withProjects} />

        {p ? (
          <div className="space-y-2 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.04] p-3 text-sm">
            <div className="flex items-center gap-2">
              <FolderKanban className="size-4 shrink-0 text-emerald-400" aria-hidden />
              <span className="font-medium">Project {p.code}</span>
              <span className="ml-auto text-xs text-muted-foreground">{p.step}</span>
            </div>
            {p.phase && p.phase !== p.step ? <p className="text-xs text-muted-foreground">Current phase: {p.phase}</p> : null}
            {pct !== null ? (
              <div className="space-y-1">
                <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
                  <div className="h-full rounded-full bg-emerald-400" style={{ width: `${pct}%` }} />
                </div>
                <p className="text-xs text-muted-foreground tabular-nums">{p.done} of {p.total} phases done</p>
              </div>
            ) : null}
          </div>
        ) : null}

        <dl className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] text-sm">
          {rows.map(([k, v]) => (
            <div key={k} className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-3 px-3 py-2.5">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="min-w-0 break-words">{v}</dd>
            </div>
          ))}
        </dl>

        <DrawerNotes key={l.id} leadId={l.id} />
      </div>

      <div className="grid shrink-0 grid-cols-2 gap-2 border-t border-white/[0.08] p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {l.phone ? (
          <>
            <CallButton leadId={l.id} phone={l.phone} leadName={l.name} className="bg-emerald-500 text-white hover:bg-emerald-500/90" />
            <WhatsAppButton phone={l.phone} />
          </>
        ) : null}
        <Button asChild variant="outline" className={cn(!openProject && "col-span-2")}>
          <Link href={`/leads/${l.id}`}>Open lead <ChevronRight /></Link>
        </Button>
        {openProject && p ? (
          <Button asChild variant="outline">
            <Link href={`/projects/${p.id}`}><FolderKanban /> Project</Link>
          </Button>
        ) : null}
        {removable ? (
          <Button variant="ghost" className="col-span-2 text-muted-foreground" onClick={remove} disabled={removing}>
            <Route /> {removing ? "Removing…" : "Remove from pipeline"}
          </Button>
        ) : null}
      </div>
    </>
  );
}

const NOTES_SHOWN = 5;

/** The drawer's notes and call notes, newest first (the call screen's dragged order is ignored here). */
function DrawerNotes({ leadId }: { leadId: string }) {
  const notes = useLeadNotes(leadId);
  const [all, setAll] = useState(false);
  const sorted = useMemo(
    () => [...(notes.data ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)),
    [notes.data],
  );
  const shown = all ? sorted : sorted.slice(0, NOTES_SHOWN);
  return (
    <section aria-label="Notes" className="space-y-2">
      <h3 className="flex items-center gap-1.5 text-sm font-medium">
        <StickyNote className="size-4 text-muted-foreground" aria-hidden /> Notes
        {notes.data ? <span className="text-xs font-normal text-muted-foreground tabular-nums">{formatCount(sorted.length)}{sorted.length >= 50 ? "+" : ""}</span> : null}
        <span className="ml-auto text-[11px] font-normal text-muted-foreground">Newest first</span>
      </h3>
      {notes.error && !notes.data ? (
        <ErrorState message={notes.error} onRetry={notes.refetch} />
      ) : !notes.data ? (
        <ListSkeleton rows={3} />
      ) : sorted.length === 0 ? (
        <p className="rounded-xl border border-dashed border-white/[0.1] p-3 text-center text-xs text-muted-foreground">No notes yet.</p>
      ) : (
        <>
          <ol className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.08]">
            {shown.map((n) => (
              <li key={n.id} className="space-y-1 px-3 py-2.5 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                  <NoteMeta note={n} />
                </div>
                {n.body ? <NoteBody note={n} className="text-sm" /> : null}
              </li>
            ))}
          </ol>
          {sorted.length > NOTES_SHOWN ? (
            <Button variant="ghost" size="sm" className="w-full" onClick={() => setAll((v) => !v)}>
              {all ? "Show fewer" : `Show all ${formatCount(sorted.length)} notes`}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}

function ProjectText({ p }: { p: NonNullable<PipelineItem["project"]> }) {
  return (
    <span className="truncate">
      <span className="text-muted-foreground">{p.code}</span>{" "}
      {p.step}{p.phase && p.step !== p.phase ? <span className="text-muted-foreground"> · {p.phase}</span> : null}
      {p.total ? <span className="text-muted-foreground"> · {p.done}/{p.total} phases</span> : null}
    </span>
  );
}
