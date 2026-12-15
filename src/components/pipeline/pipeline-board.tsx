"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  DndContext,
  DragOverlay,
  MouseSensor,
  TouchSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { ArrowRight, CalendarClock, ChevronRight, Eye, FolderKanban, MoreHorizontal, MoveRight } from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/states";
import { CallButton } from "@/components/leads/call-button";
import { useProfile } from "@/components/providers/profile-provider";
import { useStages } from "@/components/providers/stages-provider";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { useLiveQuery } from "@/hooks/use-live-query";
import { formatCount } from "@/lib/format";
import { BOARD_COLUMNS, isBoardColumn, STEP_HEX, STEP_LABELS, type BoardColumn, type PipelineItem } from "@/lib/pipeline";
import type { PipelineStage } from "@/lib/stages";
import { createClient } from "@/lib/supabase/client";
import { formatDateTime, formatRelative } from "@/lib/time";
import { cn } from "@/lib/utils";
import { setLeadStage } from "@/server/actions/leads";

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

function withoutKey<T>(m: Record<string, T>, key: string) {
  const next = { ...m };
  delete next[key];
  return next;
}

const BOARD_TABLES = ["leads", "follow_ups", "pipeline_stages", "projects"];

/**
 * Projects module: Qualified → Proposal → Follow Up → Closing. A lead's column comes from its status. Dragging a card
 * (mouse, or long-press on touch) or its "Move to" menu changes the status to that column's (Closing = Won), with Undo.
 * Leads with a project stay in Closing. Phones swipe the columns sideways; wider screens show two, then all four.
 */
export function PipelineBoard({ owner, showOwner, onOpen, onShowAll }: {
  owner: string | null;
  showOwner: boolean;
  onOpen: (lead: PipelineItem) => void;
  onShowAll: (column: BoardColumn) => void;
}) {
  const profile = useProfile();
  const { stages } = useStages();
  const board = useLiveQuery({
    queryKey: `pipeline-board:${profile.id}:${owner ?? ""}`,
    fetcher: (s) => fetchBoard(owner, s),
    tables: BOARD_TABLES,
    keep: true,
    pollMs: 60_000,
  });

  // The status each column stands for (the first active one, in pipeline order).
  const columnStage = useMemo(() => {
    const out: Partial<Record<BoardColumn, PipelineStage>> = {};
    for (const s of stages) {
      if (isBoardColumn(s.board_column) && !out[s.board_column]) out[s.board_column] = s;
    }
    return out;
  }, [stages]);

  // Moves shown before the server confirms them (lead id -> column); dropped once the board is refetched.
  const [moves, setMoves] = useState<Record<string, BoardColumn>>({});
  const [dragging, setDragging] = useState<PipelineItem | null>(null);

  const columns = useMemo(() => {
    if (!board.data) return null;
    const out = Object.fromEntries(
      BOARD_COLUMNS.map((c) => [c, { items: [...(board.data![c]?.items ?? [])], total: board.data![c]?.total ?? 0 }]),
    ) as BoardData;
    for (const [id, to] of Object.entries(moves)) {
      const from = BOARD_COLUMNS.find((c) => out[c].items.some((l) => l.id === id));
      if (!from || from === to) continue;
      const lead = out[from].items.find((l) => l.id === id)!;
      const stage = columnStage[to];
      out[from] = { items: out[from].items.filter((l) => l.id !== id), total: Math.max(0, out[from].total - 1) };
      out[to] = {
        items: [{ ...lead, step: to, stage: stage ? { id: stage.id, name: stage.name, color: stage.color, kind: stage.kind } : lead.stage }, ...out[to].items],
        total: out[to].total + 1,
      };
    }
    return out;
  }, [board.data, moves, columnStage]);

  const changeStage = async (lead: PipelineItem, to: BoardColumn, stageId: string) => {
    setMoves((m) => ({ ...m, [lead.id]: to }));
    const r = await setLeadStage({ id: lead.id, stageId });
    if (!r.ok) {
      setMoves((m) => withoutKey(m, lead.id));
      toast.error(r.error);
      return false;
    }
    await board.refetch();
    setMoves((m) => withoutKey(m, lead.id));
    return true;
  };

  const move = async (lead: PipelineItem, to: BoardColumn) => {
    if (lead.step === to || lead.project) return;
    const stage = columnStage[to];
    if (!stage) { toast.error(`No status is set for ${STEP_LABELS[to]} in Settings → Pipeline.`); return; }
    const from = lead.stage;
    const fromStep = lead.step;
    if (!(await changeStage(lead, to, stage.id))) return;
    toast.success(`${lead.name}: ${stage.name}`, {
      description: `Moved to ${STEP_LABELS[to]}${from ? ` (was ${from.name})` : ""}`,
      action: from && isBoardColumn(fromStep)
        ? { label: "Undo", onClick: () => { void changeStage({ ...lead, step: to }, fromStep, from.id); } }
        : undefined,
    });
  };

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // Long-press on touch, so a swipe still scrolls the board and the page.
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } }),
  );
  const onDragStart = (e: DragStartEvent) => setDragging((e.active.data.current?.lead as PipelineItem) ?? null);
  const onDragEnd = (e: DragEndEvent) => {
    setDragging(null);
    const lead = e.active.data.current?.lead as PipelineItem | undefined;
    const to = e.over?.id;
    if (lead && typeof to === "string" && isBoardColumn(to)) void move(lead, to);
  };

  if (board.error && !board.data) return <ErrorState message={board.error} onRetry={board.refetch} />;

  return (
    <section aria-label="Pipeline board" className="@container">
      <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
        <div
          className={cn(
            // Phones: one column at a time, swiped sideways. Wider: 2 columns, then all 4.
            "-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-2 [scrollbar-width:none]",
            "@min-[36rem]:mx-0 @min-[36rem]:grid @min-[36rem]:grid-cols-2 @min-[36rem]:overflow-visible @min-[36rem]:px-0 @min-[36rem]:pb-0",
            "@min-[56rem]:grid-cols-4",
          )}
        >
          {BOARD_COLUMNS.map((c) => (
            <BoardColumnView
              key={c}
              column={c}
              stageName={columnStage[c]?.name ?? null}
              data={columns?.[c] ?? null}
              dragging={dragging}
              showOwner={showOwner}
              onOpen={onOpen}
              onMove={move}
              canMoveTo={(col) => !!columnStage[col]}
              onShowAll={() => onShowAll(c)}
            />
          ))}
        </div>
        <DragOverlay dropAnimation={null}>
          {dragging ? <CardBody lead={dragging} showOwner={showOwner} overlay /> : null}
        </DragOverlay>
      </DndContext>
    </section>
  );
}

function BoardColumnView({ column, stageName, data, dragging, showOwner, onOpen, onMove, canMoveTo, onShowAll }: {
  column: BoardColumn;
  stageName: string | null;
  data: ColumnData | null;
  dragging: PipelineItem | null;
  showOwner: boolean;
  onOpen: (lead: PipelineItem) => void;
  onMove: (lead: PipelineItem, to: BoardColumn) => void;
  canMoveTo: (column: BoardColumn) => boolean;
  onShowAll: () => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: column, disabled: !stageName });
  const hex = STEP_HEX[column];
  const more = data ? data.total - data.items.length : 0;
  const target = isOver && dragging && dragging.step !== column;
  const hint = column === "closing" ? "Won, or in a project" : stageName ? `Status ${stageName}` : "";
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex w-[84%] shrink-0 snap-start flex-col rounded-2xl border bg-card/50 transition-colors @min-[36rem]:w-auto",
        target ? "border-white/40 bg-white/[0.06]" : "border-white/[0.08]",
      )}
      aria-label={`${STEP_LABELS[column]} column`}
    >
      <div className="flex items-center gap-2 px-3 pt-3 pb-2">
        <span className="size-2.5 rounded-full" style={{ background: hex, boxShadow: `0 0 0 3px ${hex}33` }} aria-hidden />
        <h2 className="text-sm font-semibold">{STEP_LABELS[column]}</h2>
        <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
          {data ? formatCount(data.total) : "…"}
        </span>
        <span className="ml-auto truncate text-[11px] text-muted-foreground">{hint}</span>
      </div>
      <div className="max-h-[26rem] min-h-24 flex-1 space-y-2 overflow-y-auto overscroll-contain px-2 pb-2 [scrollbar-width:thin]">
        {target ? (
          <p className="grid h-12 place-items-center rounded-xl border border-dashed border-white/30 text-xs text-foreground/80">
            Drop to set status {column === "closing" ? "Won" : stageName}
          </p>
        ) : null}
        {!data ? (
          <>
            <Skeleton className="h-[5.5rem] rounded-xl" />
            <Skeleton className="h-[5.5rem] rounded-xl" />
          </>
        ) : data.items.length === 0 && !target ? (
          <p className="grid h-24 place-items-center rounded-xl border border-dashed border-white/[0.1] px-3 text-center text-xs text-muted-foreground">
            No leads here
          </p>
        ) : (
          data.items.map((l) => (
            <DraggableCard key={l.id} lead={l} showOwner={showOwner} onOpen={() => onOpen(l)} onMove={(to) => onMove(l, to)} canMoveTo={canMoveTo} />
          ))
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

function DraggableCard({ lead, showOwner, onOpen, onMove, canMoveTo }: {
  lead: PipelineItem; showOwner: boolean; onOpen: () => void; onMove: (to: BoardColumn) => void; canMoveTo: (c: BoardColumn) => boolean;
}) {
  // A lead with a project stays in Closing.
  const { setNodeRef, attributes, listeners, isDragging } = useDraggable({ id: lead.id, data: { lead }, disabled: !!lead.project });
  return (
    <div ref={setNodeRef} className={cn("touch-manipulation", isDragging && "opacity-40")}>
      <CardBody lead={lead} showOwner={showOwner} onOpen={onOpen} onMove={onMove} canMoveTo={canMoveTo} dragProps={{ ...attributes, ...listeners }} />
    </div>
  );
}

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (parts.slice(0, 2).map((w) => [...w][0]).join("") || "?").toUpperCase();
}

function CardBody({ lead: l, showOwner, onOpen, onMove, canMoveTo, dragProps, overlay }: {
  lead: PipelineItem;
  showOwner: boolean;
  onOpen?: () => void;
  onMove?: (to: BoardColumn) => void;
  canMoveTo?: (c: BoardColumn) => boolean;
  dragProps?: React.HTMLAttributes<HTMLDivElement>;
  overlay?: boolean;
}) {
  const hex = STEP_HEX[l.step];
  const overdue = !!l.next_follow_up && new Date(l.next_follow_up) < new Date();
  const p = l.project;
  const targets = onMove && !p ? BOARD_COLUMNS.filter((c) => c !== l.step && (canMoveTo?.(c) ?? true)) : [];
  // Keep clicks on the menu and call button from opening the card or starting a drag.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <div
      {...dragProps}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (onOpen && (e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) { e.preventDefault(); onOpen(); }
      }}
      role="button"
      tabIndex={0}
      aria-label={`${l.name}, ${STEP_LABELS[l.step]}. Show details`}
      className={cn(
        "cursor-pointer rounded-xl border p-3 text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-ring",
        overlay ? "w-64 rotate-2 cursor-grabbing shadow-2xl" : "hover:brightness-125",
      )}
      style={{ background: `color-mix(in oklab, ${hex} 12%, var(--card))`, borderColor: `${hex}40` }}
    >
      <div className="flex items-start gap-2">
        <p className={cn("min-w-0 flex-1 truncate text-[11px]", overdue ? "text-red-300" : "text-muted-foreground")}>
          {l.next_follow_up ? (
            <><CalendarClock className="mr-1 inline size-3 align-[-2px]" aria-hidden />{overdue ? "Overdue · " : ""}{formatDateTime(l.next_follow_up)}</>
          ) : (
            <span title={formatDateTime(l.updated_at)}>Updated {formatRelative(l.updated_at)}</span>
          )}
        </p>
        {!overlay ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="-mt-1 -mr-1 size-7 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                aria-label={`Actions for ${l.name}`}
                onClick={stop}
                onMouseDown={stop}
                onTouchStart={stop}
                onKeyDown={stop}
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48" onClick={stop}>
              <DropdownMenuItem onSelect={() => onOpen?.()}><Eye /> View details</DropdownMenuItem>
              <DropdownMenuItem asChild><Link href={`/leads/${l.id}`}><ChevronRight /> Open lead</Link></DropdownMenuItem>
              {p ? <DropdownMenuItem asChild><Link href={`/projects/${p.id}`}><FolderKanban /> Open project</Link></DropdownMenuItem> : null}
              {targets.length ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-xs text-muted-foreground">Move to</DropdownMenuLabel>
                  {targets.map((c) => (
                    <DropdownMenuItem key={c} onSelect={() => onMove!(c)}>
                      <MoveRight style={{ color: STEP_HEX[c] }} /> {STEP_LABELS[c]}{c === "closing" ? " (Won)" : ""}
                    </DropdownMenuItem>
                  ))}
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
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
        {l.phone && !overlay ? (
          <span className="ml-auto" onClick={stop} onMouseDown={stop} onTouchStart={stop} onKeyDown={stop}>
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
