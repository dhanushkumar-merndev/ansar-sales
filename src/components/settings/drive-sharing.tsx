"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2, Lock, Share2, Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/common/confirm-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { type DriveShare, listDriveShares, removeDriveShare, shareDriveFolders } from "@/server/actions/drive";

type Project = { id: string; code: string; name: string };
const ROLE_LABEL = { reader: "Can view", writer: "Can add & edit" } as const;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Settings → Google Drive: share the CRM's Drive folders (all projects or picked ones) with Google accounts. */
export function DriveSharing() {
  const [data, setData] = useState<{ shares: DriveShare[]; projects: Project[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    const r = await listDriveShares({});
    if (r.ok) { setData(r.data); setError(null); } else setError(r.error);
  }, []);
  useEffect(() => {
    let live = true;
    void listDriveShares({}).then((r) => {
      if (!live) return;
      if (r.ok) setData(r.data); else setError(r.error);
    });
    return () => { live = false; };
  }, []);

  // One row per person: "All projects" or their projects.
  const people = useMemo(() => {
    const map = new Map<string, DriveShare[]>();
    for (const s of data?.shares ?? []) map.set(s.email, [...(map.get(s.email) ?? []), s]);
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [data]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><Users className="size-4" /> Sharing</CardTitle>
        <CardDescription>
          Give people access to the project folders in Google Drive, for all projects or the ones you pick. Google emails them a link.
          With &quot;Can add &amp; edit&quot; they can drop files into the folders from their own computer, and the files appear in the CRM.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p className="flex items-start gap-2 rounded-md border bg-muted/40 p-3 text-muted-foreground">
          <Lock className="mt-0.5 size-4 shrink-0" />
          Payment proofs (and other restricted folders) are kept in a separate admins-only Drive folder and are never shared.
          Drive access is separate from CRM roles: whoever you share with sees those folders in Drive even without a CRM login.
        </p>
        {error && !data ? <p className="text-red-300">{error}</p> : null}
        {!data && !error ? <Skeleton className="h-16 w-full" /> : null}
        {data && !people.length ? <p className="text-muted-foreground">Not shared with anyone yet.</p> : null}
        {people.length ? (
          <ul className="divide-y rounded-md border">
            {people.map(([email, shares]) => (
              <li key={email} className="flex flex-col gap-2 p-3">
                <span className="font-medium">{email}</span>
                <div className="flex flex-wrap gap-1.5">
                  {shares.map((s) => (
                    <Badge key={s.id} variant="outline" className="gap-1.5 py-1 pr-1">
                      {s.project ? `${s.project.code} ${s.project.name}`.trim() : "All projects"}
                      <span className="text-muted-foreground">· {ROLE_LABEL[s.role]}</span>
                      <ConfirmDialog
                        trigger={<button type="button" className="rounded p-0.5 hover:bg-muted" aria-label="Stop sharing"><Trash2 className="size-3" /></button>}
                        title="Stop sharing?"
                        description={`${email} loses access to ${s.project ? `the ${s.project.code} folder` : "all project folders"} in Google Drive. Files they added stay.`}
                        confirmLabel="Stop sharing"
                        destructive
                        onConfirm={async () => {
                          const r = await removeDriveShare({ id: s.id });
                          if (!r.ok) { toast.error(r.error); return false; }
                          toast.success("Sharing removed");
                          void load();
                        }}
                      />
                    </Badge>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        <Button variant="outline" onClick={() => setOpen(true)} disabled={!data}><Share2 /> Share folders</Button>
        {open && data ? <ShareDialog projects={data.projects} onClose={() => setOpen(false)} onShared={load} /> : null}
      </CardContent>
    </Card>
  );
}

function ShareDialog({ projects, onClose, onShared }: { projects: Project[]; onClose: () => void; onShared: () => Promise<void> }) {
  const [emails, setEmails] = useState("");
  const [scope, setScope] = useState<"all" | "projects">("all");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [role, setRole] = useState<"reader" | "writer">("writer");
  const [pending, setPending] = useState(false);

  const list = emails.split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
  const bad = list.filter((e) => !EMAIL_RE.test(e));
  const q = search.trim().toLowerCase();
  const shown = q ? projects.filter((p) => `${p.code} ${p.name}`.toLowerCase().includes(q)) : projects;
  const canSave = list.length > 0 && !bad.length && (scope === "all" || picked.size > 0) && !pending;

  const toggle = (id: string) => setPicked((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id); else n.add(id);
    return n;
  });

  const save = async () => {
    setPending(true);
    const r = await shareDriveFolders({ emails: list, scope, projectIds: [...picked], role });
    setPending(false);
    if (!r.ok) { toast.error(r.error); return; }
    if (r.data.failed.length) {
      toast.warning(`Shared, except: ${r.data.failed.map((f) => `${f.email} (${f.error})`).join("; ")}`, { duration: 15_000 });
    } else toast.success(`Shared. Google emailed ${list.length === 1 ? list[0] : `${list.length} people`} a link.`);
    await onShared();
    onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !pending) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Share Drive folders</DialogTitle>
          <DialogDescription>Payment proofs are never included.</DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="drive-share-emails">Google accounts (emails)</FieldLabel>
            <Textarea id="drive-share-emails" rows={2} placeholder="designer@gmail.com, site.manager@gmail.com" value={emails} onChange={(e) => setEmails(e.target.value)} />
            {bad.length ? <p className="text-xs text-red-300">Not an email: {bad.join(", ")}</p> : null}
          </Field>

          <Field>
            <FieldLabel>Which projects</FieldLabel>
            <div className="grid grid-cols-2 gap-2">
              {(["all", "projects"] as const).map((v) => (
                <button key={v} type="button" onClick={() => setScope(v)}
                  className={cn("rounded-md border p-2.5 text-left text-sm", scope === v ? "border-primary bg-primary/10" : "hover:bg-muted")}>
                  <span className="font-medium">{v === "all" ? "All projects" : "Selected projects"}</span>
                  <span className="block text-xs text-muted-foreground">{v === "all" ? "New projects too" : "Only the ones you tick"}</span>
                </button>
              ))}
            </div>
          </Field>

          {scope === "projects" ? (
            <Field>
              <Input placeholder="Search projects" value={search} onChange={(e) => setSearch(e.target.value)} />
              <div className="max-h-52 overflow-y-auto rounded-md border">
                {shown.length ? shown.map((p) => (
                  <label key={p.id} className="flex cursor-pointer items-center gap-2 border-b px-3 py-2 text-sm last:border-b-0 hover:bg-muted/50">
                    <Checkbox checked={picked.has(p.id)} onCheckedChange={() => toggle(p.id)} />
                    <span className="font-mono text-xs text-muted-foreground">{p.code}</span>
                    <span className="truncate">{p.name}</span>
                  </label>
                )) : <p className="p-3 text-sm text-muted-foreground">No projects found.</p>}
              </div>
              <p className="text-xs text-muted-foreground">{picked.size} selected</p>
            </Field>
          ) : null}

          <Field>
            <FieldLabel>Access</FieldLabel>
            <div className="grid grid-cols-2 gap-2">
              {(["writer", "reader"] as const).map((v) => (
                <button key={v} type="button" onClick={() => setRole(v)}
                  className={cn("rounded-md border p-2.5 text-left text-sm", role === v ? "border-primary bg-primary/10" : "hover:bg-muted")}>
                  <span className="font-medium">{ROLE_LABEL[v]}</span>
                  <span className="block text-xs text-muted-foreground">
                    {v === "writer" ? "Upload, rename, move, delete (the CRM follows)" : "Open and download only"}
                  </span>
                </button>
              ))}
            </div>
          </Field>
        </FieldGroup>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={pending}>Cancel</Button>
          <Button onClick={save} disabled={!canSave}>{pending ? <Loader2 className="animate-spin" /> : <Share2 />} Share</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
