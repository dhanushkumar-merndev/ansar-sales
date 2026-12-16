"use client";

import { useCallback, useEffect, useState } from "react";
import { Bot, Check, Copy, History, KeyRound, Loader2, MoreHorizontal, Pencil, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/common/confirm-dialog";
import { useProfile } from "@/components/providers/profile-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { publicEnv } from "@/lib/env";
import { formatCount } from "@/lib/format";
import { formatDate, formatDateTime, formatRelative } from "@/lib/time";
import {
  createMcpLink, listMcpLinks, listMcpLinkUses, revokeMcpLink, updateMcpLink, type McpLink, type McpLinkUse,
} from "@/server/actions/mcp";

// Settings → ChatGPT (admins): secret, read-only MCP links to this company's CRM for ChatGPT or Claude.

type Section = McpLink["sections"][number];
const SECTION_LABEL: Record<Section, string> = { leads: "Leads", projects: "Projects & files", finance: "Finance" };
const STATUS: Record<McpLink["status"], { label: string; className: string }> = {
  active: { label: "Working", className: "border-emerald-500/30 bg-emerald-500/10 text-emerald-400" },
  revoked: { label: "Revoked", className: "border-red-500/30 bg-red-500/10 text-red-400" },
  expired: { label: "Expired", className: "border-amber-500/30 bg-amber-500/10 text-amber-400" },
  creator_inactive: { label: "Stopped: creator is no longer an admin", className: "border-amber-500/30 bg-amber-500/10 text-amber-400" },
};
const EXPIRY = [
  { value: "90", label: "90 days" }, { value: "7", label: "7 days" }, { value: "30", label: "30 days" },
  { value: "365", label: "1 year" }, { value: "never", label: "Never" },
] as const;
const RATES = ["60", "30", "120"] as const;
const FILE_MINUTES = ["15", "5", "60"] as const;

type Form = {
  label: string; sections: Section[]; expiry: string; rate: string; fileMinutes: string; alertNewPlace: boolean;
};

const mcpUrl = (token: string) => `${(publicEnv.appUrl || window.location.origin).replace(/\/$/, "")}/api/mcp/${token}`;

export function McpSettings() {
  const profile = useProfile();
  const withProjects = profile.features.includes("projects");
  const [links, setLinks] = useState<McpLink[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<McpLink | null>(null);
  const [usage, setUsage] = useState<McpLink | null>(null);
  const [revoking, setRevoking] = useState<McpLink | null>(null);

  const load = useCallback(async () => {
    const r = await listMcpLinks({});
    if (r.ok) { setLinks(r.data); setError(null); } else setError(r.error);
  }, []);
  useEffect(() => {
    let live = true;
    void listMcpLinks({}).then((r) => {
      if (!live) return;
      if (r.ok) setLinks(r.data); else setError(r.error);
    });
    return () => { live = false; };
  }, []);

  return (
    <div className="grid w-full grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base"><Bot className="size-4" /> Connect ChatGPT or Claude</CardTitle>
          <CardDescription>
            Make a secret link and add it to ChatGPT (or Claude) as a connector. Then ask it about {profile.company.name}&apos;s
            leads, follow-ups{withProjects ? ", projects, project files" : ""} and finance in plain words. It can only read, and only this company.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {error && !links ? <p className="text-red-400">{error}</p> : null}
          {!links && !error ? <Skeleton className="h-20 w-full" /> : null}
          {links && !links.length ? <p className="text-muted-foreground">No links yet.</p> : null}
          {links?.length ? (
            <ul className="divide-y rounded-md border">
              {links.map((l) => (
                <li key={l.id} className="flex items-start gap-3 p-3">
                  <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{l.label}</span>
                      <Badge variant="outline" className={STATUS[l.status].className}>{STATUS[l.status].label}</Badge>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {l.sections.map((s) => <Badge key={s} variant="outline">{SECTION_LABEL[s]}</Badge>)}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      By {l.created_by ?? "someone"} on {formatDate(l.created_at)}
                      {" · "}{l.last_used_at ? `last used ${formatRelative(l.last_used_at)} · ${formatCount(l.use_count)} calls` : "never used"}
                      {l.status === "revoked" && l.revoked_at ? ` · revoked ${formatDate(l.revoked_at)}${l.revoked_by ? ` by ${l.revoked_by}` : ""}` : null}
                      {l.status !== "revoked" ? ` · ${l.expires_at ? `${l.status === "expired" ? "expired" : "expires"} ${formatDate(l.expires_at)}` : "never expires"}` : null}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {l.rate_per_minute} requests a minute · file links last {l.file_link_minutes} min · new-place alert {l.alert_new_place ? "on" : "off"}
                    </p>
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" aria-label={`Actions for ${l.label}`}><MoreHorizontal /></Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {l.status !== "revoked" ? <DropdownMenuItem onSelect={() => setEditing(l)}><Pencil /> Edit settings</DropdownMenuItem> : null}
                      <DropdownMenuItem onSelect={() => setUsage(l)}><History /> Usage log</DropdownMenuItem>
                      {l.status !== "revoked" ? (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem variant="destructive" onSelect={() => setRevoking(l)}><Trash2 /> Revoke</DropdownMenuItem>
                        </>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </li>
              ))}
            </ul>
          ) : null}
          <Button onClick={() => setCreating(true)} disabled={!links}><Plus /> Create link</Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base"><ShieldAlert className="size-4" /> Keep it safe</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-xs text-muted-foreground">
          <p>The link is the password: anyone who has it can read the data it allows, including customer phone numbers, without signing in.</p>
          <ul className="list-disc space-y-1 pl-4">
            <li>Paste it only into your own ChatGPT or Claude. Never in a chat, email or document.</li>
            <li>Tick only what it needs to read. Use a short expiry.</li>
            <li>Admins get an alert when a link is made, and (if on) when it&apos;s used from a new place.</li>
            <li>If a link leaks, or you stop using it, revoke it here. It stops at once.</li>
            <li>On ChatGPT, turn off <em>Improve the model for everyone</em> (Settings → Data controls).</li>
          </ul>
        </CardContent>
      </Card>

      {creating ? <LinkDialog withProjects={withProjects} onClose={() => setCreating(false)} onSaved={load} /> : null}
      {editing ? <LinkDialog withProjects={withProjects} link={editing} onClose={() => setEditing(null)} onSaved={load} /> : null}
      {usage ? <UsageSheet link={usage} onClose={() => setUsage(null)} /> : null}
      <ConfirmDialog
        open={!!revoking}
        onOpenChange={(o) => { if (!o) setRevoking(null); }}
        title="Revoke this link?"
        description={`"${revoking?.label ?? ""}" stops working at once. ChatGPT or Claude can no longer read the CRM through it. This can't be undone; make a new link if you need one.`}
        confirmLabel="Revoke"
        destructive
        onConfirm={async () => {
          if (!revoking) return;
          const r = await revokeMcpLink({ id: revoking.id });
          if (!r.ok) { toast.error(r.error); return false; }
          toast.success("Link revoked");
          setRevoking(null);
          void load();
        }}
      />
    </div>
  );
}

function SettingSelect({ id, label, value, onChange, options }: {
  id: string; label: string; value: string; onChange: (v: string) => void; options: readonly { value: string; label: string }[];
}) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select value={value} onValueChange={(v) => { if (v) onChange(v); }}>
        <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </Field>
  );
}

function LinkDialog({ link, withProjects, onClose, onSaved }: {
  link?: McpLink; withProjects: boolean; onClose: () => void; onSaved: () => Promise<void>;
}) {
  const profile = useProfile();
  const available: Section[] = withProjects ? ["leads", "projects", "finance"] : ["leads", "finance"];
  const [form, setForm] = useState<Form>(() => link ? {
    label: link.label, sections: link.sections, expiry: "keep", rate: String(link.rate_per_minute),
    fileMinutes: String(link.file_link_minutes), alertNewPlace: link.alert_new_place,
  } : { label: "My ChatGPT", sections: available, expiry: "90", rate: "60", fileMinutes: "15", alertNewPlace: true });
  const [pending, setPending] = useState(false);
  const [created, setCreated] = useState<{ url: string; label: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));
  const toggle = (s: Section) => set({ sections: form.sections.includes(s) ? form.sections.filter((x) => x !== s) : [...form.sections, s] });
  const canSave = form.label.trim().length > 0 && form.sections.length > 0 && !pending;

  const expiryOptions = link
    ? [{ value: "keep", label: link.expires_at ? `Keep (${formatDate(link.expires_at)})` : "Keep (never)" }, ...EXPIRY.map((e) => ({ ...e, label: e.value === "never" ? "Never" : `${e.label} from now` }))]
    : EXPIRY;

  const save = async () => {
    setPending(true);
    const settings = {
      label: form.label.trim(), sections: form.sections,
      expiresInDays: form.expiry === "never" || form.expiry === "keep" ? null : Number(form.expiry),
      ratePerMinute: Number(form.rate), fileLinkMinutes: Number(form.fileMinutes), alertNewPlace: form.alertNewPlace,
    };
    const r = link
      ? await updateMcpLink({ ...settings, id: link.id, keepExpiry: form.expiry === "keep" })
      : await createMcpLink(settings);
    setPending(false);
    if (!r.ok) { toast.error(r.error); return; }
    await onSaved();
    if (link) { toast.success("Link updated"); onClose(); return; }
    setCreated({ url: mcpUrl((r.data as unknown as { token: string }).token), label: settings.label });
  };

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Couldn't copy. Select the link and copy it.");
    }
  };

  if (created) {
    return (
      <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Copy your link now</DialogTitle>
            <DialogDescription>It is shown only once. If you lose it, revoke it and make a new one.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 text-sm">
            <div className="flex gap-2">
              <Input readOnly value={created.url} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} aria-label="ChatGPT link" />
              <Button onClick={copy} variant="outline">{copied ? <Check /> : <Copy />} {copied ? "Copied" : "Copy"}</Button>
            </div>
            <p className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 p-3 text-red-300">
              <ShieldAlert className="mt-0.5 size-4 shrink-0" />
              Anyone with this link can read {profile.company.name}&apos;s data it allows, including customer phone numbers. Don&apos;t share it, and revoke it if it leaks.
            </p>
            <div className="space-y-2">
              <p className="font-medium">Add it to ChatGPT</p>
              <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
                <li>Plugins → <em>Add</em> → <em>Add custom MCP server</em>. Name it &quot;{profile.company.name} CRM&quot;.</li>
                <li>Connection: <em>Server URL</em>, paste the link. Authentication: change <em>OAuth</em> to <em>No authentication</em>.</li>
                <li>Tick &quot;I understand and want to continue&quot; and press <em>Create as a plugin</em>.</li>
                <li>In a new chat, turn the plugin on from the + menu, then ask e.g. &quot;Which follow-ups are overdue?&quot;</li>
                <li>Older ChatGPT menus: Settings → Apps &amp; Connectors → Advanced settings → <em>Developer mode</em> on → Create.</li>
              </ol>
              <p className="text-xs text-muted-foreground">Needs ChatGPT Plus, Pro, Business or Enterprise. On ChatGPT, also turn off <em>Improve the model for everyone</em> (Settings → Data controls).</p>
            </div>
            <div className="space-y-2">
              <p className="font-medium">Or add it to Claude</p>
              <p className="text-muted-foreground">Settings → Connectors → Add custom connector → paste the link → Add.</p>
            </div>
          </div>
          <DialogFooter>
            <Button onClick={onClose}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !pending) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{link ? "Link settings" : "Create a ChatGPT link"}</DialogTitle>
          <DialogDescription>
            {link ? "The link itself stays the same." : `Read-only access to ${profile.company.name}, for ChatGPT or Claude.`}
          </DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="mcp-label">Name</FieldLabel>
            <Input id="mcp-label" maxLength={80} value={form.label} onChange={(e) => set({ label: e.target.value })} placeholder="e.g. Ansar's ChatGPT" />
          </Field>
          <Field>
            <FieldLabel>What it can read</FieldLabel>
            <div className="space-y-2 rounded-md border p-3">
              {available.map((s) => (
                <label key={s} className="flex cursor-pointer items-start gap-2 text-sm">
                  <Checkbox checked={form.sections.includes(s)} onCheckedChange={() => toggle(s)} className="mt-0.5" />
                  <span>
                    <span className="font-medium">{SECTION_LABEL[s]}</span>
                    <span className="block text-xs text-muted-foreground">
                      {s === "leads" ? "Leads with phone numbers and emails, notes, timeline, follow-ups, the Pipeline, team"
                        : s === "projects" ? "Projects, phases, site visits, and the files (also on Google Drive), which it can open and read"
                        : `Capital and expenses${withProjects ? ", project payments and payment proofs" : ""}`}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            {!form.sections.length ? <p className="text-xs text-red-400">Pick at least one.</p> : null}
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <SettingSelect id="mcp-expiry" label="Expires after" value={form.expiry} onChange={(v) => set({ expiry: v })} options={expiryOptions} />
            <SettingSelect id="mcp-rate" label="Max requests a minute" value={form.rate} onChange={(v) => set({ rate: v })}
              options={RATES.map((v) => ({ value: v, label: v }))} />
            {form.sections.includes("projects") ? (
              <SettingSelect id="mcp-file" label="File download links last" value={form.fileMinutes} onChange={(v) => set({ fileMinutes: v })}
                options={FILE_MINUTES.map((v) => ({ value: v, label: `${v} minutes` }))} />
            ) : null}
          </div>
          <Field orientation="horizontal">
            <Switch id="mcp-alert" checked={form.alertNewPlace} onCheckedChange={(v) => set({ alertNewPlace: v })} />
            <FieldLabel htmlFor="mcp-alert" className="font-normal">
              Alert admins when it&apos;s used from a new place
              <span className="block text-xs text-muted-foreground">At most once a day per place. ChatGPT&apos;s servers change address now and then.</span>
            </FieldLabel>
          </Field>
        </FieldGroup>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={pending}>Cancel</Button>
          <Button onClick={save} disabled={!canSave}>{pending ? <Loader2 className="animate-spin" /> : link ? <Check /> : <Plus />} {link ? "Save" : "Create link"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const TOOL_LABEL: Record<string, string> = {
  overview: "Overview", team: "Team", search_leads: "Search leads", get_lead: "Lead details", list_follow_ups: "Follow-ups",
  lead_stats: "Lead statistics", pipeline: "Pipeline", list_projects: "Projects", get_project: "Project details", project_files: "Project files",
  search_files: "Search files", read_project_file: "Read a file", finance_summary: "Finance summary",
  list_finance_entries: "Expense / capital entries", search: "Search", fetch: "Fetch",
};

function UsageSheet({ link, onClose }: { link: McpLink; onClose: () => void }) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ items: McpLinkUse[]; page: number; total: number; hasNextPage: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let live = true;
    void listMcpLinkUses({ id: link.id, page }).then((r) => {
      if (!live) return;
      setLoading(false);
      if (r.ok) { setData(r.data); setError(null); } else setError(r.error);
    });
    return () => { live = false; };
  }, [link.id, page]);

  const go = (p: number) => { setLoading(true); setPage(p); };

  return (
    <Sheet open onOpenChange={(o) => { if (!o) onClose(); }}>
      <SheetContent className="w-full gap-0 sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>Usage of &quot;{link.label}&quot;</SheetTitle>
          <SheetDescription>Every question ChatGPT or Claude asked the CRM through this link, newest first. Kept for 90 days. Times in IST.</SheetDescription>
        </SheetHeader>
        <div className="flex-1 overflow-y-auto px-4 pb-4">
          {error ? <p className="text-sm text-red-400">{error}</p> : null}
          {!data && !error ? <Skeleton className="h-40 w-full" /> : null}
          {data && !data.items.length ? <p className="text-sm text-muted-foreground">Not used yet.</p> : null}
          {data?.items.length ? (
            <Table className={loading ? "opacity-60" : undefined}>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Asked for</TableHead>
                  <TableHead>From</TableHead>
                  <TableHead>Result</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.items.map((u) => (
                  <TableRow key={u.id}>
                    <TableCell className="whitespace-nowrap text-xs">{formatDateTime(u.at)}</TableCell>
                    <TableCell className="text-xs">{TOOL_LABEL[u.tool] ?? u.tool}</TableCell>
                    <TableCell className="max-w-48 text-xs">
                      <span className="font-mono">{u.ip ?? "unknown"}</span>
                      {u.user_agent ? <span className="block truncate text-muted-foreground" title={u.user_agent}>{u.user_agent}</span> : null}
                    </TableCell>
                    <TableCell className="text-xs">
                      {u.ok ? <span className="text-emerald-400">OK</span> : <span className="text-red-400">Blocked (too many)</span>}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : null}
          {data && data.total > 50 ? (
            <div className="flex items-center justify-between pt-3 text-xs text-muted-foreground">
              <span>Page {data.page} of {Math.ceil(data.total / 50)} · {formatCount(data.total)} calls</span>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={page <= 1 || loading} onClick={() => go(page - 1)}>Newer</Button>
                <Button size="sm" variant="outline" disabled={!data.hasNextPage || loading} onClick={() => go(page + 1)}>Older</Button>
              </div>
            </div>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}
