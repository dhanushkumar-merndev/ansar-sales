"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { CheckCircle2, CloudUpload, ExternalLink, HardDrive, Loader2, RefreshCw, TriangleAlert, Unplug } from "lucide-react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/common/confirm-dialog";
import { DriveSharing } from "@/components/settings/drive-sharing";
import { ErrorState } from "@/components/common/states";
import { useProfile } from "@/components/providers/profile-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useLiveQuery } from "@/hooks/use-live-query";
import { useUrlState } from "@/hooks/use-url-state";
import { formatCount } from "@/lib/format";
import { createClient } from "@/lib/supabase/client";
import { formatDateTime, formatRelative } from "@/lib/time";
import { disconnectDrive, syncDriveNow } from "@/server/actions/drive";

type Status = {
  connected: boolean; google_email: string | null; status: "active" | "error" | "disconnected" | null;
  last_sync_at: string | null; last_error: string | null; connected_at: string | null; connected_by: string | null;
  root_folder_id: string | null; on_drive: number; not_on_drive: number;
};

async function fetchStatus(signal: AbortSignal) {
  const { data, error } = await createClient().rpc("drive_status").abortSignal(signal);
  if (error) throw error;
  return data as unknown as Status;
}

const RESULT_MESSAGES: Record<string, string> = {
  connected: "Google Drive connected.",
  cancelled: "Google sign-in was cancelled.",
  failed: "Couldn't connect Google Drive. Please try again.",
  no_refresh_token: "Google didn't grant offline access. Remove the CRM from your Google account's third-party access, then connect again.",
  scope: "Drive access wasn't granted. Connect again and tick the Google Drive permission.",
  not_configured: "Google Drive isn't set up on the server yet (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).",
};

/** Settings → Google Drive (admins, companies with projects): where project files are stored. */
export function DriveSettings({ configured }: { configured: boolean }) {
  const profile = useProfile();
  const { params, set } = useUrlState();
  const { data, error, refetch, isInitialLoading } = useLiveQuery({ queryKey: "drive-status", fetcher: fetchStatus, pollMs: 60_000 });
  const [syncing, startSync] = useTransition();
  const [copying, setCopying] = useState<{ copied: number; left: number } | null>(null);
  const stop = useRef(false);

  // The OAuth callback lands here with ?drive=<result>; show it once and clean the URL.
  const result = params.get("drive");
  const expected = params.get("expected");
  useEffect(() => {
    if (!result) return;
    if (result === "connected") toast.success(RESULT_MESSAGES.connected);
    else if (result === "wrong_account") toast.error(`The project files are in ${expected ?? "another"} Google account. Connect that account.`, { duration: 15_000 });
    else toast.error(RESULT_MESSAGES[result] ?? RESULT_MESSAGES.failed, { duration: 10_000 });
    set({ drive: null, expected: null }, { replace: true });
    void refetch();
  }, [result, expected, set, refetch]);

  const sync = () => startSync(async () => {
    const r = await syncDriveNow({});
    if (!r.ok) toast.error(r.error);
    else toast.success(`Synced: ${r.data.imported} new from Drive, ${r.data.updated} updated`);
    void refetch();
  });

  const copyAll = async () => {
    stop.current = false;
    const skip: string[] = [];
    let copied = 0;
    setCopying({ copied: 0, left: data?.not_on_drive ?? 0 });
    try {
      while (!stop.current) {
        const res = await fetch("/api/drive/copy", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ skip }) });
        const body = (await res.json().catch(() => ({ ok: false }))) as { ok: boolean; error?: string; copied?: number; remaining?: number; failed?: { path: string; name: string; error: string }[] };
        if (!body.ok) { toast.error(body.error ?? "Copy failed."); break; }
        copied += body.copied ?? 0;
        for (const f of body.failed ?? []) skip.push(f.path);
        setCopying({ copied, left: Math.max(0, (body.remaining ?? 0) - skip.length) });
        if (!body.copied || (body.remaining ?? 0) <= skip.length) break;
      }
      if (skip.length) toast.warning(`${formatCount(copied)} copied; ${skip.length} couldn't be copied and stay on the old storage (they still open).`, { duration: 12_000 });
      else toast.success(`${formatCount(copied)} files copied to Google Drive. The old copies are kept.`);
    } finally {
      setCopying(null);
      void refetch();
    }
  };

  if (error && !data) return <ErrorState message={error} onRetry={refetch} />;
  if (isInitialLoading || !data) return <Skeleton className="h-56 w-full max-w-3xl rounded-xl" />;

  const connected = data.connected;
  const broken = connected && data.status === "error";
  const remembered = !connected && data.google_email;
  return (
    <div className="grid max-w-3xl gap-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base"><HardDrive className="size-4" /> Google Drive</CardTitle>
          <CardDescription>
            Only for {profile.company.name}: other companies keep their own storage. Project files are kept in this Google Drive, one
            folder per project with its folders (Site images, BOQ, GFC drawings…) inside, created automatically, empty ones too. Files put
            inside those folders in Drive (from the website or Drive for desktop) appear in the CRM within about 5 minutes. Staff and
            clients open files through the CRM, as before.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {!configured ? (
            <p className="rounded-md border border-amber-400/30 bg-amber-400/10 p-3 text-amber-200">
              Not set up on the server yet: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are missing. See the README (Google Drive).
            </p>
          ) : null}

          {connected ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                {broken ? (
                  <Badge variant="outline" className="border-red-400/30 bg-red-400/10 text-red-300"><TriangleAlert className="size-3" /> Needs reconnecting</Badge>
                ) : (
                  <Badge variant="outline" className="border-emerald-400/30 bg-emerald-400/10 text-emerald-300"><CheckCircle2 className="size-3" /> Connected</Badge>
                )}
                <span className="font-medium">{data.google_email}</span>
              </div>
              <p className="text-muted-foreground">
                Connected {data.connected_at ? formatDateTime(data.connected_at) : ""}{data.connected_by ? ` by ${data.connected_by}` : ""}.
                {" "}Last sync: {data.last_sync_at ? <span title={formatDateTime(data.last_sync_at)}>{formatRelative(data.last_sync_at)}</span> : "not yet"}.
              </p>
              {data.last_error ? <p className="text-red-300">{data.last_error}</p> : null}
            </div>
          ) : remembered ? (
            <p className="text-muted-foreground">
              Disconnected. {formatCount(data.on_drive)} files are in <span className="font-medium text-foreground">{data.google_email}</span>&apos;s
              Drive and can&apos;t be opened until that account is connected again. New uploads go to the old storage meanwhile.
            </p>
          ) : (
            <p className="text-muted-foreground">Not connected. Uploads go to the CRM&apos;s own storage.</p>
          )}

          <div className="flex flex-wrap gap-2">
            {!connected || broken ? (
              <Button asChild disabled={!configured}>
                <a href="/api/drive/connect"><HardDrive /> {remembered || broken ? `Reconnect ${data.google_email}` : "Connect Google Drive"}</a>
              </Button>
            ) : null}
            {connected && data.root_folder_id ? (
              <Button asChild variant="outline">
                <a href={`https://drive.google.com/drive/folders/${encodeURIComponent(data.root_folder_id)}`} target="_blank" rel="noreferrer"><ExternalLink /> Open in Drive</a>
              </Button>
            ) : null}
            {connected && !broken ? (
              <Button variant="outline" onClick={sync} disabled={syncing}>
                {syncing ? <Loader2 className="animate-spin" /> : <RefreshCw />} Sync now
              </Button>
            ) : null}
            {connected ? (
              <ConfirmDialog
                trigger={<Button variant="ghost" className="text-muted-foreground"><Unplug /> Disconnect</Button>}
                title="Disconnect Google Drive?"
                description={
                  <>Files already in Drive stay there, but staff and clients can&apos;t open them from the CRM until <b>{data.google_email}</b> is
                  connected again. New uploads go to the CRM&apos;s own storage meanwhile. Nothing is deleted.</>
                }
                confirmLabel="Disconnect"
                destructive
                onConfirm={async () => {
                  const r = await disconnectDrive({});
                  if (!r.ok) { toast.error(r.error); return false; }
                  toast.success("Google Drive disconnected");
                  void refetch();
                }}
              />
            ) : null}
          </div>
        </CardContent>
      </Card>

      {connected && !broken ? <DriveSharing /> : null}

      {connected && !broken ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base"><CloudUpload className="size-4" /> Files from before Drive</CardTitle>
            <CardDescription>
              {formatCount(data.on_drive)} file versions are on Drive; {formatCount(data.not_on_drive)} are still on the CRM&apos;s own storage
              (they keep working there). Copying puts them in the right Drive folders. The old copies are kept, not deleted.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-3 text-sm">
            {copying ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>Copying… {formatCount(copying.copied)} done, {formatCount(copying.left)} left. Keep this page open.</span>
                <Button variant="ghost" size="sm" onClick={() => { stop.current = true; }}>Stop after this batch</Button>
              </>
            ) : data.not_on_drive > 0 ? (
              <ConfirmDialog
                trigger={<Button variant="outline"><CloudUpload /> Copy {formatCount(data.not_on_drive)} files to Drive</Button>}
                title="Copy files to Google Drive?"
                description="Each file is copied into its project's folder in Drive. This can take a while for large drawings and videos; keep this page open. The CRM's own copies are kept."
                confirmLabel="Start copying"
                onConfirm={async () => { void copyAll(); }}
              />
            ) : (
              <span className="inline-flex items-center gap-1.5 text-muted-foreground"><CheckCircle2 className="size-4 text-emerald-400" /> Every project file is on Drive.</span>
            )}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
