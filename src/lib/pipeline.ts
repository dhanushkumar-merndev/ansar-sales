// The simplified journey of a lead (Pipeline page). The step is derived by the database
// (public.list_pipeline / pipeline_summary, migration 20261008006400); never stored.

export const LOST_REASONS = {
  price: "Price",
  not_interested: "Not interested",
  no_budget: "No budget",
  went_elsewhere: "Went elsewhere",
  not_reachable: "Not reachable",
  other: "Other",
} as const;
export type LostReason = keyof typeof LOST_REASONS;
export const LOST_REASON_KEYS = Object.keys(LOST_REASONS) as [LostReason, ...LostReason[]];
export const lostReasonLabel = (r: string | null | undefined) =>
  r && r in LOST_REASONS ? LOST_REASONS[r as LostReason] : "No reason given";

export const PIPELINE_STEPS = ["new", "contacted", "follow_up", "qualified", "proposal", "closing", "project", "lost"] as const;
export type PipelineStep = (typeof PIPELINE_STEPS)[number];

/**
 * Projects module (Star Gardens): the board's columns, set only by the lead's stage (pipeline_stages.board_column,
 * migration 20261008007000): Qualified, Proposal sent, Follow up; Won or a project → Closing. New / Contacted /
 * Lost leads are in the list below, not on the board.
 */
export const BOARD_COLUMNS = ["qualified", "proposal", "follow_up", "closing"] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];
export const isBoardColumn = (v: string | null | undefined): v is BoardColumn =>
  !!v && (BOARD_COLUMNS as readonly string[]).includes(v);

/** The steps (chips, dots) in journey order: the board's columns with projects, the derived journey without. */
export const journeySteps = (withProjects: boolean): PipelineStep[] =>
  withProjects ? ["new", "contacted", ...BOARD_COLUMNS] : ["new", "contacted", "follow_up", "qualified"];

export const STEP_LABELS: Record<PipelineStep, string> = {
  new: "New",
  contacted: "Contacted",
  follow_up: "Follow Up",
  qualified: "Qualified",
  proposal: "Proposal",
  closing: "Closing",
  project: "In project",
  lost: "Lost",
};

/** Chart and dot colours per step (text labels always go with them). */
export const STEP_HEX: Record<PipelineStep, string> = {
  new: "#a1a1aa",
  contacted: "#60a5fa",
  follow_up: "#fbbf24",
  qualified: "#a78bfa",
  proposal: "#22d3ee",
  closing: "#fb923c",
  project: "#34d399",
  lost: "#f87171",
};

export const STEP_BADGE: Record<PipelineStep, string> = {
  new: "border-white/25 bg-white/10 text-white",
  contacted: "border-blue-400/30 bg-blue-400/10 text-blue-300",
  follow_up: "border-amber-400/30 bg-amber-400/10 text-amber-300",
  qualified: "border-violet-400/30 bg-violet-400/10 text-violet-300",
  proposal: "border-cyan-400/30 bg-cyan-400/10 text-cyan-300",
  closing: "border-orange-400/30 bg-orange-400/10 text-orange-300",
  project: "border-emerald-400/30 bg-emerald-400/10 text-emerald-300",
  lost: "border-red-400/30 bg-red-400/10 text-red-300",
};

/** Project phase categories after "In project" get shades of the project colour. */
export const PROJECT_STEP_HEX = ["#6ee7b7", "#34d399", "#10b981", "#059669", "#047857", "#065f46"];

export type PipelineSummary = {
  total: number;
  steps: Record<PipelineStep, number>;
  lost_reasons: { reason: string; count: number }[];
  project_steps: { step: string; count: number }[];
};

export type PipelineItem = {
  id: string;
  name: string;
  phone: string | null;
  step: PipelineStep;
  updated_at: string;
  created_at: string;
  handoff_at: string | null;
  lost_reason: string | null;
  lost_note: string | null;
  owner: { id: string; display_name: string };
  stage: { id: string; name: string; color: string; kind: string } | null;
  next_follow_up: string | null;
  project: { id: string; code: string; status: string; step: string | null; phase: string | null; done: number; total: number } | null;
};

export const isPipelineStep = (v: string | null | undefined): v is PipelineStep =>
  !!v && (PIPELINE_STEPS as readonly string[]).includes(v);
