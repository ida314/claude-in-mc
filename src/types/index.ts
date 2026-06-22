/**
 * Core shared types for the claude-in-mc agent framework.
 *
 * These are the structural contracts that flow between the planner (LLM),
 * the deterministic tool layer (execution), the skill library, and the
 * verification/repair loop. Persisted artifacts (skills, runs) also have
 * runtime validators in `src/schemas.ts`; keep the two in sync.
 */

// ---------------------------------------------------------------------------
// Spatial primitives
// ---------------------------------------------------------------------------

/** A point in the world. Minecraft uses floating-point entity coords. */
export interface Position {
  x: number;
  y: number;
  z: number;
}

/** An axis-aligned bounding box, inclusive of both corners. */
export interface Bounds {
  min: Position;
  max: Position;
}

/** The three vanilla dimensions. */
export type Dimension = "overworld" | "nether" | "end";

// ---------------------------------------------------------------------------
// World observation
// ---------------------------------------------------------------------------

/** A compact, de-duplicated view of the bot's inventory. */
export interface InventorySummary {
  /** Map of item id (e.g. "oak_log") -> total count across all slots. */
  items: Record<string, number>;
  /** Number of occupied inventory slots. */
  usedSlots: number;
  /** Total inventory slots available (main + hotbar, typically 36). */
  totalSlots: number;
}

/**
 * A snapshot of everything the agent is allowed to perceive at a tick.
 * This is the deterministic input handed to the planner; the LLM never
 * reads the live bot directly.
 */
export interface Observation {
  /** Unix epoch milliseconds when the snapshot was taken. */
  timestamp: number;
  dimension: Dimension;
  position: Position;
  health: number;
  food: number;
  experience: number;
  /** In-game time of day, 0..24000. */
  timeOfDay: number;
  /** True while it is raining/thundering in the bot's column. */
  isRaining: boolean;
  inventory: InventorySummary;
  /** Nearby block ids keyed by a relative descriptor, best-effort. */
  nearbyBlocks: Record<string, number>;
  /** Nearby entity type ids and their counts. */
  nearbyEntities: Record<string, number>;
  /** Free-form notes surfaced from the environment (chat, warnings). */
  notes: string[];
}

// ---------------------------------------------------------------------------
// Goals & skills
// ---------------------------------------------------------------------------

/**
 * A goal handed to the agent. `concrete` goals are machine-checkable
 * (e.g. "gather 64 oak logs"); `fuzzy` goals require LLM judgement
 * (e.g. "build a small starter house").
 */
export interface SkillGoal {
  id: string;
  /** Raw natural-language request from the user. */
  text: string;
  kind: "concrete" | "fuzzy";
  /** Optional structured target parsed from `text` for concrete goals. */
  target?: {
    item?: string;
    quantity?: number;
    structure?: string;
    location?: Position;
  };
  createdAt: number;
}

/** Lifecycle state of a skill in the library. */
export type SkillStatus =
  | "proposed" // verifier + code generated, not yet validated
  | "validated" // passed static validation + sandbox dry-run
  | "promoted" // passed live verification, reusable
  | "quarantined" // failed or flagged unsafe; not auto-runnable
  | "deprecated"; // superseded by a newer skill

/** Persisted descriptor for a reusable skill in the library. */
export interface SkillMetadata {
  id: string;
  name: string;
  description: string;
  status: SkillStatus;
  /** Semantic version, bumped on repair/improvement. */
  version: number;
  /** Tags for retrieval (e.g. ["gather", "wood"]). */
  tags: string[];
  /** Names of other skills this skill calls. */
  dependencies: string[];
  /** Relative path to the skill source within data/skills. */
  sourcePath: string;
  /** Relative path to the verifier source within data/skills. */
  verifierPath: string;
  createdAt: number;
  updatedAt: number;
  /** Aggregate execution stats for retrieval ranking. */
  stats: {
    attempts: number;
    successes: number;
    lastRunAt?: number;
  };
}

/** Outcome of executing a single skill (or skill attempt). */
export interface SkillResult {
  skillId: string;
  success: boolean;
  /** Wall-clock duration of the attempt in milliseconds. */
  durationMs: number;
  /** Observation captured immediately after the attempt. */
  observationAfter?: Observation;
  /** Verifier outcome, if a verifier ran. */
  verification?: VerificationResult;
  /** Normalized error when `success` is false. */
  error?: NormalizedError;
  /** Free-form structured output the skill chose to return. */
  output?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/** One decomposed step toward a goal. */
export interface Subgoal {
  id: string;
  description: string;
  /** Skill id chosen to satisfy this subgoal, if resolved. */
  skillId?: string;
  status: "pending" | "running" | "succeeded" | "failed" | "skipped";
  /** Machine-checkable success condition in human-readable form. */
  successCriteria: string;
  dependsOn: string[];
}

/** An ordered plan produced by the planner for a goal. */
export interface AgentPlan {
  goalId: string;
  /** Short rationale from the planner (audit trail). */
  rationale: string;
  subgoals: Subgoal[];
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

/** A full record of one agent attempt at a goal, persisted to data/runs. */
export interface AgentRun {
  id: string;
  goal: SkillGoal;
  plan?: AgentPlan;
  status: "pending" | "running" | "succeeded" | "failed" | "aborted";
  startedAt: number;
  finishedAt?: number;
  /** Ordered skill results produced during the run. */
  results: SkillResult[];
  /** Whether this run was allowed to actually act in the world. */
  liveExecution: boolean;
  /** Free-form, append-only event log entries (also mirrored to JSONL). */
  events: string[];
}

// ---------------------------------------------------------------------------
// Verification & errors
// ---------------------------------------------------------------------------

/** Result of running a skill's verifier against the post-execution world. */
export interface VerificationResult {
  passed: boolean;
  /** 0..1 confidence; 1 for deterministic checks, <1 for fuzzy LLM judging. */
  confidence: number;
  /** Human-readable explanation of the verdict. */
  reason: string;
  /** Whether an LLM was used to reach the verdict (vs. deterministic check). */
  usedLlm: boolean;
}

/** Stable categories the repair loop can branch on. */
export type ErrorCategory =
  | "timeout"
  | "pathfinding"
  | "missing_resource"
  | "missing_tool"
  | "invalid_skill"
  | "sandbox_violation"
  | "safety_block"
  | "environment"
  | "llm"
  | "unknown";

/**
 * A normalized, classifiable error. Raw exceptions from Mineflayer/skills are
 * mapped into this shape so the planner and repair loop reason over stable
 * categories instead of brittle message strings.
 */
export interface NormalizedError {
  category: ErrorCategory;
  message: string;
  /** Whether retrying or repairing could plausibly help. */
  retryable: boolean;
  /** Original error name/code, retained for debugging. */
  cause?: string;
  /** Arbitrary structured context (e.g. missing item id). */
  context?: Record<string, unknown>;
}
