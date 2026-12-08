"use client";

import { useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Archive, ArchiveRestore, ArrowDownUp, ArrowLeft, CalendarPlus, Check, Loader2, Mail, MoreHorizontal, Pencil, Phone, Send, StickyNote, UserRoundCog, X } from "lucide-react";
import { toast } from "sonner";
import { LeadAdsClientButton } from "@/components/ads/lead-ads-client-button";
import { DueBadge, ReminderBadge, StatusBadge } from "@/components/common/badges";
import { ConfirmDialog } from "@/components/common/confirm-dialog";
import { PinButton, PipelineButton, StarButton } from "@/components/common/star-pin-buttons";
import { EmptyState, ErrorState, FetchingIndicator, ListSkeleton } from "@/components/common/states";
import { CompleteFollowUpDialog, FollowUpDialog } from "@/components/follow-ups/follow-up-dialogs";
import { CallButton, WhatsAppButton } from "@/components/leads/call-button";
import { LeadNotesDialog } from "@/components/leads/call-notes";
import { LeadFormDialog } from "@/components/leads/lead-form-dialog";
import { LeadProjectActions } from "@/components/projects/lead-project-actions";
import { ShareFilesDialog } from "@/components/leads/share-files-dialog";
import { ScrollBox } from "@/components/common/scroll-box";
import { SharedLinksCard } from "@/components/leads/shared-links-card";
import { StaffSelect } from "@/components/leads/staff-select";
import { TemperatureBadge, TemperatureSelect } from "@/components/leads/temperature-select";
import { Timeline } from "@/components/leads/timeline";
import { useProfile } from "@/components/providers/profile-provider";
import { useStages } from "@/components/providers/stages-provider";
import { useStageChange } from "@/components/leads/stage-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { forLead, useLiveQuery } from "@/hooks/use-live-query";
import { leadsReturnHref, useLeadsReturnHref } from "@/lib/leads-return";
import { leadFollowUpsKey, leadKey, TIMELINE_PAGE, timelineKey, type LeadDetail, type TimelinePage } from "@/lib/lead-queries";
import type { Initial } from "@/lib/list-queries";
import { fetchLead, fetchLeadFollowUps, fetchTimeline, type Activity, type LeadFollowUp } from "@/lib/queries";
import { formatDate, formatDateTime, formatRelative } from "@/lib/time";
import type { NicheOption } from "@/lib/types";
import { cn } from "@/lib/utils";
import { setCallDuration } from "@/server/actions/calls";
import { cancelFollowUp } from "@/server/actions/follow-ups";
import { addNote, assignLead, correctNote, setLeadArchived } from "@/server/actions/leads";
import { toggleLeadPin, toggleLeadPipeline, toggleLeadStar } from "@/server/actions/stars";

const TIMELINE_MAX = 500;
/** Talk time can be corrected for a day after the call (set_call_duration enforces it too). */
const CALL_EDIT_MS = 24 * 60 * 60 * 1000;

/** The server's first reads of the lead, its pending follow-ups and its first timeline page. */
type LeadPageInitial = { lead: Initial<LeadDetail | null>; followUps: Initial<LeadFollowUp[]>; timeline: Initial<TimelinePage> };

export function LeadDetailView({ leadId, initialNiches, initial }: { leadId: string; initialNiches: NicheOption[]; initial?: LeadPageInitial }) {
  const profile = useProfile();
  const backHref = useLeadsReturnHref();
  const router = useRouter();
  // Read the list address again on click: this page may have been kept from an earlier visit.
  const goBack = (e: React.MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    router.push(leadsReturnHref());
  };
  const isAdmin = profile.role === "admin";
  const [timelineLimit, setTimelineLimit] = useState(TIMELINE_PAGE);

  const lead = useLiveQuery({
    queryKey: leadKey(profile.id, leadId), fetcher: (s) => fetchLead(leadId, s), tables: ["leads", "niches", "lead_stars"], match: forLead(leadId), keep: true, initial: initial?.lead,
  });
  const followUps = useLiveQuery({
    queryKey: leadFollowUpsKey(profile.id, leadId), fetcher: (s) => fetchLeadFollowUps(leadId, s), tables: ["follow_ups", "leads"], match: forLead(leadId), keep: true, initial: initial?.followUps,
  });
  const timeline = useLiveQuery({
    queryKey: timelineKey(profile.id, leadId, timelineLimit),
    fetcher: (s) => fetchTimeline(leadId, timelineLimit, s),
    tables: ["lead_activities", "leads"],
    match: forLead(leadId),
    keep: true,
    initial: initial?.timeline,
  });

  const [editOpen, setEditOpen] = useState(false);
  const [editSnapshot, setEditSnapshot] = useState<{ version: number } | null>(null);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [reschedule, setReschedule] = useState<LeadFollowUp | null>(null);
  const [completing, setCompleting] = useState<LeadFollowUp | null>(null);
  const [assignOpen, setAssignOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [timelineOrder, setTimelineOrder] = useState<"newest" | "oldest">("newest");
  const [timelineFilter, setTimelineFilter] = useState<string>("all");

  const refreshAll = () => {
    lead.refetch();
    followUps.refetch();
    timeline.refetch();
  };

  // Before the early returns below: hooks must run in the same order on every render.
  const displayedTimeline = useMemo(() => {
    let items = timeline.data?.items ?? [];
    if (timelineFilter !== "all") {
      if (timelineFilter === "follow_up") {
        items = items.filter((a) => a.type.startsWith("follow_up_"));
      } else {
        items = items.filter((a) => a.type === timelineFilter);
      }
    }
    if (timelineOrder === "oldest") {
      return [...items].reverse();
    }
    return items;
  }, [timeline.data?.items, timelineFilter, timelineOrder]);

  if (lead.error && !lead.data) return <ErrorState message={lead.error} onRetry={lead.refetch} />;
  if (lead.isInitialLoading) return <DetailSkeleton />;
  const l = lead.data;
  if (!l) {
    return (
      <EmptyState
        title="Lead not available"
        description="It doesn't exist, was archived, or was reassigned so you no longer have access."
        action={<Button variant="outline" asChild><Link href={backHref} onClick={goBack}><ArrowLeft /> Back to leads</Link></Button>}
      />
    );
  }
  const archived = Boolean(l.archived_at);
  const canEdit = !archived;
  const next = followUps.data?.[0];

  return (
    <>
      <div className="mb-4 flex items-center justify-between gap-2">
        <Button variant="ghost" size="sm" asChild className="-ml-2"><Link href={backHref} onClick={goBack}><ArrowLeft /> Leads</Link></Button>
        <FetchingIndicator show={lead.isFetching || followUps.isFetching || timeline.isFetching} />
      </div>

      {archived ? (
        <div role="status" className="mb-4 rounded-md border bg-muted px-3 py-2 text-sm text-muted-foreground">
          Archived {formatDate(l.archived_at!)}. Restore it to make changes.
        </div>
      ) : null}

      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-1">
            <h1 className="truncate text-2xl font-semibold tracking-tight">{l.name}</h1>
            {canEdit ? (
              <>
                <StarButton id={l.id} starred={!!l.stars[0]?.starred} action={toggleLeadStar} onChanged={lead.refetch} />
                <PinButton id={l.id} pinned={!!l.stars[0]?.pinned_at} action={toggleLeadPin} onChanged={lead.refetch} />
                {profile.features.includes("projects") ? (
                  <PipelineButton id={l.id} inPipeline={!!l.pipeline_added_at} action={toggleLeadPipeline} onChanged={lead.refetch} />
                ) : null}
              </>
            ) : null}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <StatusBadge stageId={l.stage_id} status={l.status} />
            {canEdit ? (
              <TemperatureSelect leadId={l.id} value={l.temperature} onChanged={refreshAll} />
            ) : l.temperature ? <TemperatureBadge value={l.temperature} /> : null}
            {l.source === "facebook" ? <SourceBadge meta={l.source_meta} /> : null}
            {l.company_name ? <><span className="text-foreground">{l.company_name}</span><span aria-hidden>·</span></> : null}
            <span>{l.niche.name}</span>
            {l.lead_source ? <><span aria-hidden>·</span><span>Source: <span className="text-foreground">{l.lead_source.name}</span></span></> : null}
            <span aria-hidden>·</span>
            <span>Owner: <span className="text-foreground">{l.owner.display_name}</span></span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <LeadProjectActions lead={l} onChanged={refreshAll} />
          {canEdit ? <LeadAdsClientButton leadId={l.id} leadName={l.name} onChanged={timeline.refetch} /> : null}
          {canEdit ? <CallButton leadId={l.id} phone={l.phone_normalized} leadName={l.name} onLogged={refreshAll} /> : null}
          {canEdit ? <WhatsAppButton phone={l.phone_normalized} /> : null}
          {canEdit ? <Button variant="outline" onClick={() => setShareOpen(true)}><Send /> Share files</Button> : null}
          {canEdit ? <StatusSelect leadId={l.id} stageId={l.stage_id} onChanged={refreshAll} /> : null}
          {canEdit ? (
            <Button variant="outline" onClick={() => { setEditSnapshot({ version: l.version }); setEditOpen(true); }}><Pencil /> Edit</Button>
          ) : null}
          {isAdmin ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="outline" size="icon" aria-label="More actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {canEdit ? <DropdownMenuItem onSelect={() => setAssignOpen(true)}><UserRoundCog /> Reassign</DropdownMenuItem> : null}
                <ArchiveMenuItem leadId={l.id} archived={archived} onDone={refreshAll} />
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)]">
        <div className="space-y-5">
          <Card className={cn(next?.due_at && new Date(next.due_at) < new Date() && "border-red-200")}>
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <CardTitle className="text-base">Upcoming follow-ups</CardTitle>
              {canEdit ? <Button size="sm" onClick={() => setScheduleOpen(true)}><CalendarPlus /> Schedule</Button> : null}
            </CardHeader>
            <CardContent>
              {followUps.isInitialLoading ? (
                <Skeleton className="h-16 w-full" />
              ) : followUps.error && !followUps.data ? (
                <ErrorState message={followUps.error} onRetry={followUps.refetch} />
              ) : !followUps.data?.length ? (
                <p className="text-sm text-muted-foreground">No pending follow-ups.</p>
              ) : (
                // Three follow-ups show; more scroll inside the card.
                <ScrollBox label="Upcoming follow-ups" className={cn(followUps.data.length > 3 && "max-h-[356px]")}>
                  <ul className="space-y-3">
                    {followUps.data.map((f, i) => {
                      const overdue = new Date(f.due_at) < new Date();
                      const reminder = f.reminder_deliveries.find((d) => d.revision === f.revision) ?? null;
                      return (
                        <li key={f.id} className={cn("rounded-md border p-3", i === 0 && "bg-accent/40", overdue && "border-red-200 bg-red-50/50")}>
                          <div className="flex items-start justify-between gap-2">
                            <p className="text-sm font-medium">{f.task}</p>
                            <DueBadge overdue={overdue} />
                          </div>
                          <p className={cn("mt-0.5 text-sm", overdue ? "text-red-700" : "text-muted-foreground")}>
                            {formatDateTime(f.due_at)} · {formatRelative(f.due_at)}
                          </p>
                          <ReminderBadge reminder={reminder} />
                          {canEdit ? (
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              <Button size="xs" onClick={() => setCompleting(f)}><Check /> Complete</Button>
                              <Button size="xs" variant="outline" onClick={() => setReschedule(f)}>Reschedule</Button>
                              <ConfirmDialog
                                trigger={<Button size="xs" variant="ghost"><X /> Cancel</Button>}
                                title="Cancel this follow-up?"
                                description="The reminder will not be sent. This is recorded in the timeline."
                                confirmLabel="Cancel follow-up"
                                destructive
                                onConfirm={async () => {
                                  const r = await cancelFollowUp({ id: f.id });
                                  if (!r.ok) { toast.error(r.error); return false; }
                                  toast.success("Follow-up cancelled");
                                  refreshAll();
                                }}
                              />
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </ScrollBox>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="text-base">Contact</CardTitle></CardHeader>
            <CardContent className="space-y-2 text-sm">
              {canEdit ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2"><Phone className="size-4 text-muted-foreground" />{l.phone}</span>
                  <div className="flex items-center gap-1.5">
                    <WhatsAppButton size="sm" phone={l.phone_normalized} />
                    <CallButton size="sm" leadId={l.id} phone={l.phone_normalized} leadName={l.name} onLogged={refreshAll} />
                  </div>
                </div>
              ) : (
                <a href={`tel:${l.phone_normalized}`} className="flex items-center gap-2 hover:underline"><Phone className="size-4 text-muted-foreground" />{l.phone}</a>
              )}
              {l.email ? <a href={`mailto:${l.email}`} className="flex items-center gap-2 break-all hover:underline"><Mail className="size-4 text-muted-foreground" />{l.email}</a> : <p className="text-muted-foreground">No email</p>}
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 pt-2 text-muted-foreground">
                <dt>Created</dt><dd className="text-foreground">{formatDateTime(l.created_at)}</dd>
                <dt>By</dt><dd className="text-foreground">{l.creator?.display_name ?? "—"}</dd>
                <dt>Updated</dt><dd className="text-foreground">{formatDateTime(l.updated_at)}</dd>
              </dl>
            </CardContent>
          </Card>

          <SharedLinksCard leadId={l.id} leadName={l.name} phone={l.phone_normalized} profileId={profile.id} canEdit={canEdit} onShare={() => setShareOpen(true)} />
        </div>

        {/* On wide screens Activity fills the column, so it ends level with the left cards. */}
        <div className="flex flex-col gap-5">
          {canEdit ? <NoteComposer leadId={l.id} onAdded={timeline.refetch} /> : null}
          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-3">
              <CardTitle className="text-base">Activity</CardTitle>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button variant="outline" size="xs" className="h-7 gap-1 text-xs" onClick={() => setNotesOpen(true)}>
                  <StickyNote className="size-3" /> All notes
                </Button>
                <Select value={timelineFilter} onValueChange={setTimelineFilter}>
                  <SelectTrigger className="h-7 w-[115px] text-xs" aria-label="Filter activity type">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end">
                    <SelectItem value="all">All activity</SelectItem>
                    <SelectItem value="note">Notes</SelectItem>
                    <SelectItem value="call_logged">Calls</SelectItem>
                    <SelectItem value="follow_up">Follow-ups</SelectItem>
                    <SelectItem value="status_changed">Stages</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  variant="outline"
                  size="xs"
                  className="h-7 gap-1 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => setTimelineOrder((o) => (o === "newest" ? "oldest" : "newest"))}
                  title={timelineOrder === "newest" ? "Showing newest first — click for oldest first" : "Showing oldest first — click for newest first"}
                >
                  <ArrowDownUp className="size-3" />
                  <span>{timelineOrder === "newest" ? "Newest" : "Oldest"}</span>
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {timeline.isInitialLoading ? (
                <ListSkeleton rows={4} />
              ) : timeline.error && !timeline.data ? (
                <ErrorState message={timeline.error} onRetry={timeline.refetch} />
              ) : (
                // A fixed height: long histories scroll inside the card instead of stretching the page.
                <ScrollBox label="Activity history" className="h-[min(70svh,640px)] min-h-[360px]">
                  {displayedTimeline.length === 0 ? (
                    <p className="py-16 text-center text-xs text-muted-foreground">
                      No matching activity found.
                    </p>
                  ) : (
                    <Timeline
                      items={displayedTimeline}
                      renderNoteActions={(a) => (canEdit && (a.actor_id === profile.id || isAdmin) ? <CorrectNote note={a} onDone={timeline.refetch} /> : null)}
                      renderCallActions={(a) => (canEdit && (isAdmin || a.actor_id === profile.id) ? <EditTalkTime call={a} anyAge={isAdmin} onDone={timeline.refetch} /> : null)}
                    />
                  )}
                  {timeline.data?.hasMore && timelineLimit < TIMELINE_MAX ? (
                    <Button variant="outline" size="sm" className="mt-4 w-full" disabled={timeline.isFetching} onClick={() => setTimelineLimit((n) => n + TIMELINE_PAGE)}>
                      {timeline.isFetching && <Loader2 className="animate-spin" />} Show older activity
                    </Button>
                  ) : null}
                </ScrollBox>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      <LeadFormDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        initialNiches={initialNiches}
        lead={editOpen && editSnapshot ? { id: l.id, version: editSnapshot.version, name: l.name, company_name: l.company_name, phone: l.phone, email: l.email, niche: l.niche, source: l.lead_source } : undefined}
        latestVersion={l.version}
        onSaved={refreshAll}
      />
      <FollowUpDialog open={scheduleOpen} onOpenChange={setScheduleOpen} leadId={l.id} onDone={refreshAll} />
      <FollowUpDialog open={!!reschedule} onOpenChange={(o) => !o && setReschedule(null)} followUp={reschedule ?? undefined} onDone={refreshAll} />
      <CompleteFollowUpDialog
        open={!!completing}
        onOpenChange={(o) => !o && setCompleting(null)}
        followUp={completing}
        lead={canEdit ? { id: l.id, name: l.name, phone: l.phone_normalized } : null}
        onDone={refreshAll}
      />
      {isAdmin ? <AssignDialog open={assignOpen} onOpenChange={setAssignOpen} leadId={l.id} currentOwner={l.owner_id} onDone={refreshAll} /> : null}
      <LeadNotesDialog leadId={l.id} leadName={l.name} open={notesOpen} onOpenChange={setNotesOpen} />
      {canEdit ? <ShareFilesDialog open={shareOpen} onOpenChange={setShareOpen} leadId={l.id} leadName={l.name} phone={l.phone_normalized} onShared={timeline.refetch} /> : null}
    </>
  );
}

function StatusSelect({ leadId, stageId, onChanged }: { leadId: string; stageId: string; onChanged: () => void }) {
  const { stages, byId } = useStages();
  const { optimistic, pending, pick, dialog } = useStageChange(leadId, onChanged);
  const current = byId.get(stageId);
  return (
    <>
      <Select
        value={optimistic ?? stageId}
        disabled={pending || stages.length === 0}
        onValueChange={(next) => {
          if (next !== stageId) pick(next);
        }}
      >
        <SelectTrigger className="w-[180px]" aria-label="Change stage">
          {pending ? <Loader2 className="size-4 animate-spin" /> : null}
          <SelectValue placeholder={current?.name ?? "Stage"} />
        </SelectTrigger>
        <SelectContent>
          {/* An archived current stage stays visible so the select shows it. */}
          {current?.archived_at ? <SelectItem value={current.id} disabled>{current.name}</SelectItem> : null}
          {stages.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
        </SelectContent>
      </Select>
      {dialog}
    </>
  );
}

/** Where a Facebook lead came from (form, ad, campaign). */
function SourceBadge({ meta }: { meta: { form_name?: string; ad_name?: string; campaign_name?: string } }) {
  const detail = [meta.form_name && `Form: ${meta.form_name}`, meta.ad_name && `Ad: ${meta.ad_name}`, meta.campaign_name && `Campaign: ${meta.campaign_name}`]
    .filter(Boolean).join(" · ");
  return (
    <Badge variant="outline" className="border-blue-400/30 bg-blue-400/10 text-blue-300" title={detail || undefined}>Facebook</Badge>
  );
}

function NoteComposer({ leadId, onAdded }: { leadId: string; onAdded: () => void }) {
  const [body, setBody] = useState("");
  const [pending, start] = useTransition();
  const submit = () => {
    if (!body.trim() || pending) return;
    start(async () => {
      const r = await addNote({ leadId, body });
      if (!r.ok) return void toast.error(r.error);
      setBody("");
      toast.success("Note added");
      onAdded();
    });
  };
  return (
    <Card>
      <CardContent className="space-y-3 pt-5">
        <label htmlFor="note" className="block text-sm font-medium pb-2 text-foreground">Add note</label>
        <Textarea
          id="note"
          rows={3}
          maxLength={5000}
          placeholder="What happened? (Ctrl+Enter to save)"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit(); }}
        />
        <div className="flex justify-end pt-1">
          <Button size="sm" onClick={submit} disabled={pending || !body.trim()}>{pending && <Loader2 className="animate-spin" />}Save note</Button>
        </div>
      </CardContent>
    </Card>
  );
}

function CorrectNote({ note, onDone }: { note: Activity; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [body, setBody] = useState(note.body ?? "");
  const [pending, start] = useTransition();
  return (
    <>
      <Button variant="link" size="xs" className="h-auto px-0 text-muted-foreground" onClick={() => { setBody(note.body ?? ""); setOpen(true); }}>Correct</Button>
      <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Correct note</DialogTitle>
            <DialogDescription>The original text stays in the activity history.</DialogDescription>
          </DialogHeader>
          <Textarea rows={4} value={body} maxLength={5000} onChange={(e) => setBody(e.target.value)} aria-label="Note" />
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>Cancel</Button>
            <Button
              disabled={pending || !body.trim()}
              onClick={() => start(async () => {
                const r = await correctNote({ noteId: note.id, body });
                if (!r.ok) return void toast.error(r.error);
                toast.success("Note corrected");
                setOpen(false);
                onDone();
              })}
            >
              {pending && <Loader2 className="animate-spin" />}Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Pencil beside a call's talk time: the caller's own call for a day after it, any call for admins (as the database allows). */
function EditTalkTime({ call, anyAge, onDone }: { call: Activity; anyAge: boolean; onDone: () => void }) {
  const current = typeof call.meta?.duration_seconds === "number" ? call.meta.duration_seconds : null;
  const [now] = useState(() => Date.now());
  const [open, setOpen] = useState(false);
  const [minutes, setMinutes] = useState("");
  const [seconds, setSeconds] = useState("");
  const [pending, start] = useTransition();
  const total = (Number(minutes) || 0) * 60 + (Number(seconds) || 0);
  const valid = (minutes !== "" || seconds !== "") && total <= 86400;
  if (!anyAge && now - new Date(call.created_at).getTime() >= CALL_EDIT_MS) return null;
  const openEditor = () => {
    setMinutes(current === null ? "" : String(Math.floor(current / 60)));
    setSeconds(current === null ? "" : String(current % 60));
    setOpen(true);
  };
  return (
    <>
      {current === null ? (
        <Button variant="link" size="xs" className="h-auto px-0 text-muted-foreground" onClick={openEditor}>Add talk time</Button>
      ) : (
        <Button variant="ghost" size="icon-xs" className="size-5 text-muted-foreground hover:text-foreground" aria-label="Edit talk time" title="Edit talk time" onClick={openEditor}>
          <Pencil className="size-3" />
        </Button>
      )}
      <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Talk time</DialogTitle>
            <DialogDescription>How long the call lasted. The timeline shows that it was edited and the measured time.</DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Input inputMode="numeric" className="w-20" aria-label="Minutes" value={minutes} onChange={(e) => setMinutes(e.target.value.replace(/\D/g, "").slice(0, 4))} />
            <span className="text-sm text-muted-foreground">min</span>
            <Input inputMode="numeric" className="w-20" aria-label="Seconds" value={seconds} onChange={(e) => setSeconds(e.target.value.replace(/\D/g, "").slice(0, 2))} />
            <span className="text-sm text-muted-foreground">s</span>
          </div>
          {total > 86400 ? <p className="text-xs text-destructive">At most 24 hours.</p> : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>Cancel</Button>
            <Button
              disabled={pending || !valid}
              onClick={() => start(async () => {
                const r = await setCallDuration({ activityId: call.id, seconds: total });
                if (!r.ok) return void toast.error(r.error);
                toast.success("Talk time saved");
                setOpen(false);
                onDone();
              })}
            >
              {pending && <Loader2 className="animate-spin" />}Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ArchiveMenuItem({ leadId, archived, onDone }: { leadId: string; archived: boolean; onDone: () => void }) {
  return (
    <ConfirmDialog
      trigger={<DropdownMenuItem onSelect={(e) => e.preventDefault()}>{archived ? <><ArchiveRestore /> Restore</> : <><Archive /> Archive</>}</DropdownMenuItem>}
      title={archived ? "Restore this lead?" : "Archive this lead?"}
      description={archived ? "The owner will see it again." : "It will be hidden from sales and reminders will stop. History is kept and it can be restored."}
      confirmLabel={archived ? "Restore" : "Archive"}
      destructive={!archived}
      onConfirm={async () => {
        const r = await setLeadArchived({ id: leadId, archived: !archived });
        if (!r.ok) { toast.error(r.error); return false; }
        toast.success(archived ? "Lead restored" : "Lead archived");
        onDone();
      }}
    />
  );
}

function AssignDialog({ open, onOpenChange, leadId, currentOwner, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; leadId: string; currentOwner: string; onDone: () => void }) {
  const [owner, setOwner] = useState<string | null>(currentOwner);
  const [pending, start] = useTransition();
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!pending) { onOpenChange(o); setOwner(currentOwner); } }}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Reassign lead</DialogTitle>
          <DialogDescription>Pending follow-ups and reminders move to the new owner. The previous owner loses access.</DialogDescription>
        </DialogHeader>
        <StaffSelect value={owner} onChange={setOwner} />
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>Cancel</Button>
          <Button
            disabled={pending || !owner || owner === currentOwner}
            onClick={() => start(async () => {
              const r = await assignLead({ id: leadId, ownerId: owner });
              if (!r.ok) return void toast.error(r.error);
              toast.success("Lead reassigned");
              onOpenChange(false);
              onDone();
            })}
          >
            {pending && <Loader2 className="animate-spin" />}Reassign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DetailSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-8 w-64" />
      <div className="grid gap-5 lg:grid-cols-[360px_1fr]">
        <Skeleton className="h-64" />
        <Skeleton className="h-96" />
      </div>
    </div>
  );
}
