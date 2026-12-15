"use client";

import Link from "next/link";
import { ArrowRight, CalendarClock, ChevronRight, Eye, FolderKanban, MoreHorizontal } from "lucide-react";
import { ErrorState } from "@/components/common/states";
import { CallButton } from "@/components/leads/call-button";
import { useProfile } from "@/components/providers/profile-provider";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { useLiveQuery } from "@/hooks/use-live-query";
import { formatCount } from "@/lib/format";
import { BOARD_COLUMNS, STEP_HEX, STEP_LABELS, type BoardColumn, type PipelineItem } from "@/lib/pipeline";
import { createClient } from "@/lib/supabase/client";
import { formatDateTime, formatRelative } from "@/lib/time";

/** Cards per column (each column scrolls); the rest are in the list below ("View all"). */
const PER_COLUMN = 50;

type ColumnData = { items: PipelineItem[]; total: number };
type BoardData = Record<BoardColumn, ColumnData>;

async function fetchBoard(owner: string | null, signal: AbortSignal) {
  const { data, error } = await createClient()
    .rpc("pipeline_board", { p_owner_id: owner, p_limit: PER_COLUMN })
    .abortSignal(signal);
  if (error) throw error;
  return data as unknown as BoardData;
}

const BOARD_TABLES = ["leads", "follow_ups", "pipeline_stages", "projects"];

/**
 * Projects module: Qualified → Proposal → Follow Up → Closing. A lead's column comes from the status its salesperson
 * sets (nobody drags cards). Phones swipe the columns sideways; wider screens show two, then all four, side by side.
 */
export function PipelineBoard({ owner, showOwner, onOpen, onShowAll }: {
  owner: string | null;
  showOwner: boolean;
  onOpen: (lead: PipelineItem) => void;
  onShowAll: (column: BoardColumn) => void;
}) {
  const profile = useProfile();
  const board = useLiveQuery({
    queryKey: `pipeline-board:${profile.id}:${owner ?? ""}`,
    fetcher: (s) => fetchBoard(owner, s),
    tables: BOARD_TABLES,
    keep: true,
    pollMs: 60_000,
  });

  if (board.error && !board.data) return <ErrorState message={board.error} onRetry={board.refetch} />;

  return (
    <section aria-label="Pipeline board" className="@container">
      <div
        className={[
          // Phones: one column at a time, swiped sideways. Wider: 2 columns, then all 4.
          "-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-2 [scrollbar-width:none]",
          "@min-[36rem]:mx-0 @min-[36rem]:grid @min-[36rem]:grid-cols-2 @min-[36rem]:overflow-visible @min-[36rem]:px-0 @min-[36rem]:pb-0",
          "@min-[56rem]:grid-cols-4",
        ].join(" ")}
      >
        {BOARD_COLUMNS.map((c) => (
          <BoardColumnView
            key={c}
            column={c}
            data={board.data?.[c] ?? null}
            showOwner={showOwner}
            onOpen={onOpen}
            onShowAll={() => onShowAll(c)}
          />
        ))}
      </div>
    </section>
  );
}

const COLUMN_HINT: Record<BoardColumn, string> = {
  qualified: "Status Qualified",
  proposal: "Status Proposal sent",
  follow_up: "Status Follow up",
  closing: "Won, or in a project",
};

function BoardColumnView({ column, data, showOwner, onOpen, onShowAll }: {
  column: BoardColumn;
  data: ColumnData | null;
  showOwner: boolean;
  onOpen: (lead: PipelineItem) => void;
  onShowAll: () => void;
}) {
  const hex = STEP_HEX[column];
  const more = data ? data.total - data.items.length : 0;
  return (
    <div
      className="flex w-[84%] shrink-0 snap-start flex-col rounded-2xl border border-white/[0.08] bg-card/50 @min-[36rem]:w-auto"
      aria-label={`${STEP_LABELS[column]} column`}
    >
      <div className="flex items-center gap-2 px-3 pt-3 pb-2">
        <span className="size-2.5 rounded-full" style={{ background: hex, boxShadow: `0 0 0 3px ${hex}33` }} aria-hidden />
        <h2 className="text-sm font-semibold">{STEP_LABELS[column]}</h2>
        <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
          {data ? formatCount(data.total) : "…"}
        </span>
        <span className="ml-auto truncate text-[11px] text-muted-foreground">{COLUMN_HINT[column]}</span>
      </div>
      <div className="max-h-[26rem] min-h-24 flex-1 space-y-2 overflow-y-auto overscroll-contain px-2 pb-2 [scrollbar-width:thin]">
        {!data ? (
          <>
            <Skeleton className="h-[5.5rem] rounded-xl" />
            <Skeleton className="h-[5.5rem] rounded-xl" />
          </>
        ) : data.items.length === 0 ? (
          <p className="grid h-24 place-items-center rounded-xl border border-dashed border-white/[0.1] px-3 text-center text-xs text-muted-foreground">
            No leads here
          </p>
        ) : (
          data.items.map((l) => <LeadCard key={l.id} lead={l} showOwner={showOwner} onOpen={() => onOpen(l)} />)
        )}
      </div>
      {more > 0 ? (
        <button
          type="button"
          onClick={onShowAll}
          className="flex items-center justify-center gap-1 border-t border-white/[0.06] px-3 py-2 text-xs text-muted-foreground hover:text-foreground"
        >
          View all {formatCount(data!.total)} in the list <ArrowRight className="size-3.5" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (parts.slice(0, 2).map((w) => [...w][0]).join("") || "?").toUpperCase();
}

function LeadCard({ lead: l, showOwner, onOpen }: { lead: PipelineItem; showOwner: boolean; onOpen: () => void }) {
  const hex = STEP_HEX[l.step];
  const overdue = !!l.next_follow_up && new Date(l.next_follow_up) < new Date();
  const p = l.project;
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <div
      onClick={onOpen}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) { e.preventDefault(); onOpen(); }
      }}
      role="button"
      tabIndex={0}
      aria-label={`${l.name}, ${STEP_LABELS[l.step]}. Show details`}
      className="cursor-pointer rounded-xl border p-3 text-left outline-none hover:brightness-125 focus-visible:ring-2 focus-visible:ring-ring"
      style={{ background: `color-mix(in oklab, ${hex} 12%, var(--card))`, borderColor: `${hex}40` }}
    >
      <div className="flex items-start gap-2">
        <p className={`min-w-0 flex-1 truncate text-[11px] ${overdue ? "text-red-300" : "text-muted-foreground"}`}>
          {l.next_follow_up ? (
            <><CalendarClock className="mr-1 inline size-3 align-[-2px]" aria-hidden />{overdue ? "Overdue · " : ""}{formatDateTime(l.next_follow_up)}</>
          ) : (
            <span title={formatDateTime(l.updated_at)}>Updated {formatRelative(l.updated_at)}</span>
          )}
        </p>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="-mt-1 -mr-1 size-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              aria-label={`Actions for ${l.name}`}
              onClick={stop}
              onKeyDown={stop}
            >
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44" onClick={stop}>
            <DropdownMenuItem onSelect={onOpen}><Eye /> View details</DropdownMenuItem>
            <DropdownMenuItem asChild><Link href={`/leads/${l.id}`}><ChevronRight /> Open lead</Link></DropdownMenuItem>
            {p ? <DropdownMenuItem asChild><Link href={`/projects/${p.id}`}><FolderKanban /> Open project</Link></DropdownMenuItem> : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <p className="mt-1 truncate font-medium">{l.name}</p>
      <p className="truncate text-xs text-muted-foreground tabular-nums">
        {[l.phone, l.stage?.name].filter(Boolean).join(" · ") || "No phone number"}
      </p>
      {p ? (
        <p className="mt-1 flex min-w-0 items-center gap-1 text-xs text-emerald-300">
          <FolderKanban className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">Project {p.code}{p.step ? ` · ${p.step}` : ""}{p.total ? ` · ${p.done}/${p.total} phases` : ""}</span>
        </p>
      ) : null}
      <div className="mt-2.5 flex items-center gap-2">
        {showOwner ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
            <span
              className="grid size-6 shrink-0 place-items-center rounded-full text-[10px] font-semibold"
              style={{ background: `${hex}26`, color: hex, boxShadow: `inset 0 0 0 1px ${hex}55` }}
              aria-hidden
            >
              {initials(l.owner.display_name)}
            </span>
            <span className="truncate">{l.owner.display_name}</span>
          </span>
        ) : null}
        {l.phone ? (
          <span className="ml-auto" onClick={stop} onKeyDown={stop}>
            <CallButton
              leadId={l.id}
              phone={l.phone}
              leadName={l.name}
              iconOnly
              variant="ghost"
              size="icon-sm"
              className="size-7 rounded-full text-emerald-400 hover:bg-emerald-400/10 hover:text-emerald-300"
            />
          </span>
        ) : null}
      </div>
    </div>
  );
}
