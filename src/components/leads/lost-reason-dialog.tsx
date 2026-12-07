"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { LOST_REASONS, type LostReason } from "@/lib/pipeline";
import { cn } from "@/lib/utils";

/** The reason picker on its own, for forms that save it with other fields (the call screen). */
export function LostReasonFields({ reason, note, onChange, idPrefix = "lost" }: {
  reason: LostReason | null; note: string; onChange: (v: { reason: LostReason | null; note: string }) => void; idPrefix?: string;
}) {
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label id={`${idPrefix}-reason-label`}>Why was it lost?</Label>
        <div role="radiogroup" aria-labelledby={`${idPrefix}-reason-label`} className="flex flex-wrap gap-1.5">
          {(Object.keys(LOST_REASONS) as LostReason[]).map((r) => (
            <button
              key={r}
              type="button"
              role="radio"
              aria-checked={reason === r}
              onClick={() => onChange({ reason: r, note })}
              className={cn(
                "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                reason === r ? "border-red-400/50 bg-red-400/15 text-red-200" : "border-white/15 text-muted-foreground hover:bg-white/5",
              )}
            >
              {LOST_REASONS[r]}
            </button>
          ))}
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-note`}>Note <span className="text-muted-foreground">(optional)</span></Label>
        <Textarea
          id={`${idPrefix}-note`}
          value={note}
          maxLength={500}
          rows={2}
          placeholder="e.g. Went with a cheaper vendor"
          onChange={(e) => onChange({ reason, note: e.target.value })}
        />
      </div>
    </div>
  );
}

/** Asked before a lead moves to a lost stage; the move only happens on Save. */
export function LostReasonDialog({ open, onOpenChange, stageName, onConfirm }: {
  open: boolean; onOpenChange: (open: boolean) => void; stageName: string;
  onConfirm: (v: { reason: LostReason; note: string }) => Promise<boolean>;
}) {
  const [saving, setSaving] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(o) => !saving && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Move to {stageName}</DialogTitle>
          <DialogDescription>The reason shows on the Pipeline page and in the lead&apos;s timeline.</DialogDescription>
        </DialogHeader>
        {/* Mounted only while open, so every opening starts empty. */}
        <LostReasonForm
          saving={saving}
          onCancel={() => onOpenChange(false)}
          onSave={async (v) => {
            setSaving(true);
            const ok = await onConfirm(v);
            setSaving(false);
            if (ok) onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function LostReasonForm({ saving, onCancel, onSave }: { saving: boolean; onCancel: () => void; onSave: (v: { reason: LostReason; note: string }) => void }) {
  const [value, setValue] = useState<{ reason: LostReason | null; note: string }>({ reason: null, note: "" });
  return (
    <>
      <LostReasonFields reason={value.reason} note={value.note} onChange={setValue} />
      <DialogFooter>
        <Button variant="outline" onClick={onCancel} disabled={saving}>Cancel</Button>
        <Button onClick={() => value.reason && !saving && onSave({ reason: value.reason, note: value.note.trim() })} disabled={!value.reason || saving}>
          {saving ? <Loader2 className="size-4 animate-spin" /> : null}
          Mark as lost
        </Button>
      </DialogFooter>
    </>
  );
}
