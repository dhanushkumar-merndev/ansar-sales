"use client";

import { useEffect, useState, useTransition } from "react";
import { BellRing, CheckCircle2, ExternalLink, Loader2, QrCode, Send, Unplug } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { toast } from "sonner";
import { BrandName } from "@/components/app/brand";
import { ConfirmDialog } from "@/components/common/confirm-dialog";
import { PageHeader } from "@/components/common/page-header";
import { DriveSettings } from "@/components/settings/drive-settings";
import { McpSettings } from "@/components/settings/mcp-settings";
import { NotificationsCard } from "@/components/settings/notifications-card";
import { PipelineSettings } from "@/components/settings/pipeline-settings";
import { TableColumnsCard } from "@/components/settings/table-columns-card";
import { ChannelPicker, WhatsAppCard } from "@/components/settings/whatsapp-card";
import { useProfile } from "@/components/providers/profile-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useLiveQuery } from "@/hooks/use-live-query";
import { useIsMobile } from "@/hooks/use-mobile";
import { useUrlState } from "@/hooks/use-url-state";
import { rolesLabel, SUPER_ADMIN_LABEL } from "@/lib/constants";
import { can } from "@/lib/permissions";
import { fetchNotifyChannels, fetchTelegramStatus } from "@/lib/queries";
import { formatDateTime } from "@/lib/time";
import { changePassword } from "@/server/actions/auth";
import { createTelegramLink, disconnectTelegram, sendTestNotification } from "@/server/actions/telegram";

/** `whatsappNumber`: the CRM's WhatsApp business number (digits), or null when WhatsApp isn't set up. */
export function SettingsView({ whatsappNumber = null, driveConfigured = false }: { whatsappNumber?: string | null; driveConfigured?: boolean }) {
  const profile = useProfile();
  const { params, set } = useUrlState();
  const isAdmin = profile.role === "admin";
  const withDrive = isAdmin && profile.features.includes("projects");
  const asked = params.get("tab");
  const tab = isAdmin && asked === "pipeline" ? "pipeline" : withDrive && asked === "drive" ? "drive"
    : isAdmin && asked === "ai" ? "ai" : "account";
  return (
    <div className="w-full space-y-6">
      <PageHeader
        title="Settings"
        description={tab === "pipeline"
          ? `Lead stages of ${profile.company.name}.`
          : tab === "drive" ? `Where ${profile.company.name}'s project files are stored.`
          : tab === "ai" ? `Ask ChatGPT or Claude about ${profile.company.name}'s CRM.`
          : `Your account credentials, workspace profile and ${whatsappNumber ? "Telegram / WhatsApp alerts" : "Telegram reminder integration"}.`}
      />
      {isAdmin ? (
        <Tabs value={tab} onValueChange={(v) => set({ tab: v === "account" ? null : v })}>
          <TabsList>
            <TabsTrigger value="account">Account</TabsTrigger>
            <TabsTrigger value="pipeline">Pipeline</TabsTrigger>
            {withDrive ? <TabsTrigger value="drive">Google Drive</TabsTrigger> : null}
            <TabsTrigger value="ai">ChatGPT</TabsTrigger>
          </TabsList>
        </Tabs>
      ) : null}
      {tab === "pipeline" ? <PipelineSettings />
        : tab === "drive" ? <DriveSettings configured={driveConfigured} />
        : tab === "ai" ? <McpSettings />
        : <AccountSettings whatsappNumber={whatsappNumber} />}
    </div>
  );
}

function AccountSettings({ whatsappNumber }: { whatsappNumber: string | null }) {
  const profile = useProfile();
  return (
      <div className="grid w-full grid-cols-1 gap-6 lg:grid-cols-2 items-start">
        {/* Left Column: Identity & Permissions */}
        <div className="space-y-6">
          <Card>
            <CardHeader>
              <div className="flex items-center gap-3">
                <div className="flex size-11 items-center justify-center rounded-full bg-white/[0.08] text-base font-semibold text-foreground ring-1 ring-white/[0.12]">
                  {profile.display_name.slice(0, 2).toUpperCase()}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <CardTitle className="truncate text-base">{profile.display_name}</CardTitle>
                    <Badge variant="outline" className="border-white/10 bg-white/5 text-xs text-foreground">
                      {profile.isSuperAdmin ? SUPER_ADMIN_LABEL : rolesLabel(profile.roles, profile.features)}
                    </Badge>
                  </div>
                  <CardDescription className="truncate text-xs">@{profile.username}</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-3 pt-1 text-sm">
              <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] bg-background/50">
                <div className="flex items-center justify-between px-3.5 py-2.5">
                  <span className="text-xs text-muted-foreground">Display name</span>
                  <span className="font-medium text-foreground">{profile.display_name}</span>
                </div>
                <div className="flex items-center justify-between px-3.5 py-2.5">
                  <span className="text-xs text-muted-foreground">Username</span>
                  <span className="font-mono text-xs text-foreground">@{profile.username}</span>
                </div>
                <div className="flex items-center justify-between px-3.5 py-2.5">
                  <span className="text-xs text-muted-foreground">Access role</span>
                  <span className="font-medium text-foreground">{profile.isSuperAdmin ? SUPER_ADMIN_LABEL : rolesLabel(profile.roles, profile.features)}</span>
                </div>
                <div className="flex items-center justify-between px-3.5 py-2.5">
                  <span className="text-xs text-muted-foreground">Workspace</span>
                  <BrandName name={profile.company.name} highlight={profile.company.brandHighlight} className="font-medium text-foreground" />
                </div>
                <div className="flex items-center justify-between px-3.5 py-2.5">
                  <span className="text-xs text-muted-foreground">Account status</span>
                  <span className="inline-flex items-center gap-1.5 font-medium text-emerald-400 text-xs">
                    <span className="size-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(16,185,129,0.7)]" />
                    Active
                  </span>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium text-muted-foreground">Role privileges</CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground space-y-2 pt-0">
              {profile.role === "admin" && (
                <ul className="list-disc space-y-1.5 pl-4 text-foreground/80">
                  <li>Manage team users, reset passwords & update roles</li>
                  <li>Full pipeline visibility across all sales representatives</li>
                  <li>Assign, reassign, archive & restore leads</li>
                  <li>Manage niche categories (rename & merge)</li>
                  <li>Access company capital & operating expenses</li>
                </ul>
              )}
              {profile.roles.includes("sales") && profile.role !== "admin" && (
                <ul className="list-disc space-y-1.5 pl-4 text-foreground/80">
                  <li>Create leads & track personal sales pipeline</li>
                  <li>Schedule, complete & reschedule follow-ups</li>
                  <li>Add and correct lead notes with audit timeline</li>
                  <li>Personal sales performance analytics</li>
                  <li>Receive private Telegram task reminders</li>
                </ul>
              )}
              {profile.roles.includes("account") && profile.role !== "admin" && (
                <ul className="list-disc space-y-1.5 pl-4 text-foreground/80">
                  <li>Record contributed capital entries</li>
                  <li>Track monthly operating expense categories</li>
                  <li>Audit trail for financial corrections</li>
                  <li>Finance summary dashboard & metrics</li>
                </ul>
              )}
              {profile.roles.includes("architect_manager") && (
                <ul className="list-disc space-y-1.5 pl-4 text-foreground/80">
                  <li>Run site visits and capture the site location</li>
                  <li>Lead your projects: phases, deadlines and designers</li>
                  <li>Approve drawings before the client sees them</li>
                </ul>
              )}
              {profile.roles.includes("landscape_designer") && (
                <ul className="list-disc space-y-1.5 pl-4 text-foreground/80">
                  <li>Work on the phases assigned to you</li>
                  <li>Upload layouts, decks, BOQs and drawings for approval</li>
                  <li>Telegram alerts before and after deadlines</li>
                </ul>
              )}
              {profile.roles.includes("execution") && (
                <ul className="list-disc space-y-1.5 pl-4 text-foreground/80">
                  <li>Daily site logs with photos</li>
                  <li>BOQ progress and the handover snag list</li>
                  <li>Approved drawings for your sites</li>
                </ul>
              )}
              {profile.role === "ads_manager" && (
                <ul className="list-disc space-y-1.5 pl-4 text-foreground/80">
                  <li>Ad results of the companies assigned by the super admin</li>
                  <li>Campaign categories for shared ad accounts</li>
                  <li>Ads clients: their Meta connection and portal logins</li>
                  <li>Telegram alerts for new clients and ad account problems</li>
                </ul>
              )}
            </CardContent>
          </Card>

          <PasswordCard />
        </div>

        {/* Right Column: alerts on the phone (Telegram / WhatsApp), table columns */}
        <div className="space-y-6">
          <PhoneAlerts whatsappNumber={whatsappNumber} />
          {can.useLeads(profile.roles) ? <TableColumnsCard /> : null}
        </div>
      </div>
  );
}

/**
 * Alerts on the phone: Telegram and (when set up) WhatsApp. One of them is active at a time; the per-type
 * switches below apply to whichever it is.
 */
function PhoneAlerts({ whatsappNumber }: { whatsappNumber: string | null }) {
  const profile = useProfile();
  const [tgLinking, setTgLinking] = useState(false);
  const [waLinking, setWaLinking] = useState(false);
  // Neither connection is published over Realtime; poll briefly while a link is outstanding.
  const telegram = useLiveQuery({ queryKey: "telegram-status", fetcher: fetchTelegramStatus, pollMs: tgLinking ? 4000 : 60_000 });
  const channels = useLiveQuery({ queryKey: `notify-channels:${profile.id}`, fetcher: fetchNotifyChannels, pollMs: waLinking ? 3000 : 60_000 });
  const tgConnected = telegram.data?.status === "connected";
  const waConnected = channels.data?.whatsapp?.status === "connected";
  const active = channels.data?.active ?? "telegram";
  // Linking either one makes it the active channel: read the other side again when a connection changes.
  const refetchChannels = channels.refetch;
  const tgConnectedAt = telegram.data?.connected_at ?? null;
  useEffect(() => { void refetchChannels(); }, [tgConnectedAt, refetchChannels]);
  const refetchTelegram = telegram.refetch;
  const waConnectedAt = channels.data?.whatsapp?.connected_at ?? null;
  useEffect(() => { void refetchTelegram(); }, [waConnectedAt, refetchTelegram]);

  const activeReady = active === "whatsapp" ? waConnected : tgConnected;
  return (
    <>
      {whatsappNumber && tgConnected && waConnected ? <ChannelPicker active={active} onChanged={() => { void channels.refetch(); }} /> : null}
      <TelegramCard status={telegram} active={active === "telegram" || !whatsappNumber} onLinking={setTgLinking} />
      {whatsappNumber ? <WhatsAppCard status={channels} businessNumber={whatsappNumber} onLinking={setWaLinking} /> : null}
      <NotificationsCard connected={activeReady} channel={active === "whatsapp" && whatsappNumber ? "WhatsApp" : "Telegram"} />
    </>
  );
}

type TelegramStatus = { data: Awaited<ReturnType<typeof fetchTelegramStatus>> | undefined; isInitialLoading: boolean; refetch: () => unknown };

function TelegramCard({ status, active, onLinking }: { status: TelegramStatus; active: boolean; onLinking: (pending: boolean) => void }) {
  const [pending, start] = useTransition();
  const [testing, startTest] = useTransition();
  const isMobile = useIsMobile();
  const [link, setLink] = useState<{ url: string; previousConnectedAt: string | null } | null>(null);
  const conn = status.data;
  const connected = conn?.status === "connected";
  // The link is done once the connection changes after it was created (also covers Reconnect).
  const linkUsed = !!link && connected && conn?.connected_at !== link.previousConnectedAt;
  const pendingLink = link && !linkUsed ? link.url : null;
  useEffect(() => onLinking(!!pendingLink), [pendingLink, onLinking]);

  return (
    <>
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          Telegram reminders
          {status.isInitialLoading ? null : connected ? (
            <Badge variant="outline" className="gap-1 border-emerald-200 bg-emerald-50 text-emerald-800"><CheckCircle2 className="size-3" />Connected</Badge>
          ) : conn?.status === "blocked" ? (
            <Badge variant="outline" className="border-red-200 bg-red-50 text-red-700">Bot blocked</Badge>
          ) : (
            <Badge variant="outline">Not connected</Badge>
          )}
        </CardTitle>
        <CardDescription>Get a private Telegram message when a follow-up assigned to you is due (usually within 15 seconds).</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {status.isInitialLoading ? <Skeleton className="h-9 w-48" /> : (
          <>
            {conn ? (
              <p className="text-muted-foreground">
                {conn.telegram_username ? <>Linked to <span className="text-foreground">@{conn.telegram_username}</span> · </> : null}
                since {formatDateTime(conn.connected_at)}
                {conn.status === "blocked" ? <span className="block text-red-700">Reminders are failing because the bot was blocked or the chat is unavailable. Reconnect below.</span> : null}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={pending}
                onClick={() => start(async () => {
                  const r = await createTelegramLink();
                  if (!r.ok) return void toast.error(r.error);
                  setLink({ url: r.data.url, previousConnectedAt: conn?.connected_at ?? null });
                  // On a phone, open Telegram directly; on a computer, show a QR code to scan instead.
                  if (isMobile) window.open(r.data.url, "_blank", "noopener,noreferrer");
                })}
              >
                {pending ? <Loader2 className="animate-spin" /> : <Send />}
                {connected ? "Reconnect Telegram" : "Connect Telegram"}
              </Button>
              {connected && active ? (
                <Button
                  variant="outline"
                  disabled={testing}
                  onClick={() => startTest(async () => {
                    const r = await sendTestNotification();
                    if (!r.ok) return void toast.error(r.error);
                    toast.success("Test message queued. It should arrive in a few seconds.");
                  })}
                >
                  {testing ? <Loader2 className="animate-spin" /> : <BellRing />} Send test message
                </Button>
              ) : null}
              {conn ? (
                <ConfirmDialog
                  trigger={<Button variant="outline"><Unplug /> Disconnect</Button>}
                  title="Disconnect Telegram?"
                  description="You will stop receiving follow-up reminders."
                  confirmLabel="Disconnect"
                  destructive
                  onConfirm={async () => {
                    const r = await disconnectTelegram();
                    if (!r.ok) { toast.error(r.error); return false; }
                    toast.success("Telegram disconnected");
                    status.refetch();
                  }}
                />
              ) : null}
            </div>
            {pendingLink ? (
              <div className="flex flex-col items-center gap-4 rounded-md border bg-muted/40 p-4 sm:flex-row sm:items-start">
                {/* Rendered locally: the link holds a single-use token, so it is never sent to a QR service. */}
                <div className="hidden shrink-0 rounded-md bg-white p-3 md:block">
                  <QRCodeSVG value={pendingLink} size={168} marginSize={0} title="Scan to connect Telegram" />
                </div>
                <div className="space-y-2 text-muted-foreground">
                  <p className="hidden items-center gap-1.5 font-medium text-foreground md:flex"><QrCode className="size-4" /> Scan with your phone camera</p>
                  <ol className="list-decimal space-y-1 pl-4">
                    <li className="hidden md:list-item">Point your phone camera at the code and open the link in Telegram.</li>
                    <li>Press <strong>Start</strong> in the bot chat.</li>
                    <li>This page shows <em>Connected</em> within a few seconds.</li>
                  </ol>
                  <p className="text-xs">The link is valid for 15 minutes and works once.</p>
                  <a href={pendingLink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-foreground underline">
                    {isMobile ? "Open Telegram again" : "Or open Telegram on this computer"} <ExternalLink className="size-3" />
                  </a>
                </div>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
    </>
  );
}

function PasswordCard() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [pending, start] = useTransition();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== confirm) return void toast.error("New passwords don't match.");
    start(async () => {
      const r = await changePassword({ currentPassword: current, newPassword: next });
      if (!r.ok) return void toast.error(r.error);
      setCurrent(""); setNext(""); setConfirm("");
      toast.success("Password changed");
    });
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Change password</CardTitle>
        <CardDescription>Keep your account secure with a strong password (minimum 8 characters).</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="w-full" noValidate>
          <FieldGroup className="gap-3.5">
            <Field>
              <FieldLabel htmlFor="pw-current">Current password</FieldLabel>
              <Input id="pw-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
            </Field>
            <Field>
              <FieldLabel htmlFor="pw-new">New password</FieldLabel>
              <Input id="pw-new" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
            </Field>
            <Field>
              <FieldLabel htmlFor="pw-confirm">Confirm new password</FieldLabel>
              <Input id="pw-confirm" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            </Field>
            <div className="pt-1">
              <Button type="submit" disabled={pending || !current || next.length < 8} className="w-fit">
                {pending && <Loader2 className="animate-spin" />}Update password
              </Button>
            </div>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}
