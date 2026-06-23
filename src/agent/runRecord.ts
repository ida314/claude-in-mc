/**
 * Rich agent-run records (Run 5).
 *
 * A run record is the durable, replayable artifact of one attempt at a user
 * goal. It captures everything needed to audit and learn from the run:
 *
 *   run_id · user_goal · plan · selected skills · generated-skills placeholder ·
 *   attempts (per subgoal, with verifier output + normalized error + analysis) ·
 *   observations · protection events · final result · verifier output
 *
 * This is the Run-5 record. It is intentionally distinct from the Phase-1
 * {@link import("../types/index.js").AgentRun} (still used by the legacy runner
 * and its schema test); records carry `schemaVersion: 2` so readers can tell
 * them apart. Everything is zod-validated on write and on read.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { z } from "zod";

import { runRecordPath } from "../storage/paths.js";
import { NORMALIZED_ERROR_CODES } from "../skills/errors.js";
import type { NormalizedError } from "../skills/errors.js";
import { PlanSchema } from "../planner/schema.js";
import type { Plan, SubgoalType } from "../planner/index.js";
import type { VerifierResult } from "../verify/index.js";
import type { ProtectionEvent } from "../safety/protectionService.js";
import type { StructuredObservation } from "../skills/observations.js";
import type { SkillRunMode } from "./skillRunner.js";
import type { AnalyzedCategory, ErrorAnalysis } from "./errorAnalyzer.js";

// --- zod schemas -----------------------------------------------------------

const PositionSchema = z.object({ x: z.number(), y: z.number(), z: z.number() });

export const VerifierResultSchema = z.object({
  success: z.boolean(),
  score: z.number(),
  reasons: z.array(z.string()),
  missingRequirements: z.array(z.string()),
  recommendedNextActions: z.array(z.string()),
  usedLlm: z.boolean(),
});

export const NormalizedErrorSchema = z.object({
  code: z.enum(NORMALIZED_ERROR_CODES),
  message: z.string(),
  stack: z.string().optional(),
  action: z.string().optional(),
  worldState: z.record(z.string(), z.unknown()).optional(),
  repairHint: z.string(),
});

const ANALYZED_CATEGORIES = [
  "execution_error",
  "missing_precondition",
  "bad_pathing",
  "missing_item",
  "incorrect_recipe",
  "unreachable_target",
  "timeout",
  "fuzzy_goal_failure",
  "unsafe_code_attempt",
  "protected_region_violation",
] as const satisfies readonly AnalyzedCategory[];

export const ErrorAnalysisSchema = z.object({
  category: z.enum(ANALYZED_CATEGORIES),
  summary: z.string(),
  normalized: NormalizedErrorSchema.nullable(),
  retryable: z.boolean(),
  recommendedNextActions: z.array(z.string()),
});

export const ProtectionEventSchema = z.object({
  timestamp: z.string(),
  decision: z.enum(["denied", "allowed_by_override", "allowed_protection_off"]),
  action: z.enum(["break", "place"]),
  actionLabel: z.string().optional(),
  position: PositionSchema,
  blockType: z.string().optional(),
  reason: z.string(),
  matchedRegion: z.string().optional(),
  matchedRule: z.string().optional(),
  confidence: z.enum(["certain", "uncertain"]),
  goalId: z.string().optional(),
  subgoalId: z.string().optional(),
});

// Observations are best-effort telemetry; validate loosely so a future field
// never breaks reading an old record.
const ObservationSchema = z.object({ timestamp: z.number() }).passthrough();

const SUBGOAL_TYPES = [
  "gather",
  "craft",
  "smelt",
  "navigate",
  "build",
  "explore",
  "verify",
  "custom",
] as const satisfies readonly SubgoalType[];

export const SubgoalAttemptSchema = z.object({
  subgoalId: z.string(),
  description: z.string(),
  type: z.enum(SUBGOAL_TYPES),
  attempt: z.number().int().positive(),
  skillId: z.string().nullable(),
  skillGenerationNeeded: z.boolean(),
  status: z.enum(["succeeded", "failed", "skipped", "skill_generation_needed"]),
  output: z.record(z.string(), z.unknown()).nullable(),
  verification: VerifierResultSchema.nullable(),
  error: NormalizedErrorSchema.nullable(),
  analysis: ErrorAnalysisSchema.nullable(),
});

export const FinalResultSchema = z.object({
  success: z.boolean(),
  reason: z.string(),
  subgoalsSucceeded: z.number().int().nonnegative(),
  subgoalsTotal: z.number().int().nonnegative(),
});

export const AgentRunRecordSchema = z.object({
  schemaVersion: z.literal(2),
  runId: z.string().min(1),
  userGoal: z.string().min(1),
  goalKind: z.enum(["concrete", "fuzzy"]),
  planner: z.string(),
  mode: z.enum(["mock", "live"]),
  liveExecution: z.boolean(),
  protectionDisabled: z.boolean(),
  plan: PlanSchema,
  selectedSkills: z.array(z.string()),
  generatedSkills: z.array(z.string()),
  attempts: z.array(SubgoalAttemptSchema),
  observations: z.array(ObservationSchema),
  protectionEvents: z.array(ProtectionEventSchema),
  verifierOutput: VerifierResultSchema.nullable(),
  finalResult: FinalResultSchema,
  status: z.enum(["succeeded", "failed", "aborted"]),
  startedAt: z.number().int(),
  finishedAt: z.number().int(),
});

// --- types -----------------------------------------------------------------

/** One recorded attempt at a single subgoal. */
export interface SubgoalAttempt {
  subgoalId: string;
  description: string;
  type: SubgoalType;
  /** 1-based attempt index for this subgoal. */
  attempt: number;
  skillId: string | null;
  skillGenerationNeeded: boolean;
  status: "succeeded" | "failed" | "skipped" | "skill_generation_needed";
  output: Record<string, unknown> | null;
  verification: VerifierResult | null;
  error: NormalizedError | null;
  analysis: ErrorAnalysis | null;
}

/** The overall verdict for the run. */
export interface FinalResult {
  success: boolean;
  reason: string;
  subgoalsSucceeded: number;
  subgoalsTotal: number;
}

/** A complete, persisted run record. */
export interface AgentRunRecord {
  schemaVersion: 2;
  runId: string;
  userGoal: string;
  goalKind: "concrete" | "fuzzy";
  /** Name of the planner used (e.g. "mock", "llm:local-model"). */
  planner: string;
  mode: SkillRunMode;
  liveExecution: boolean;
  protectionDisabled: boolean;
  plan: Plan;
  /** Distinct skill ids actually selected during the run. */
  selectedSkills: string[];
  /** Placeholder for ids of skills the run flagged for generation (Run 6). */
  generatedSkills: string[];
  attempts: SubgoalAttempt[];
  observations: StructuredObservation[];
  protectionEvents: ProtectionEvent[];
  /** Aggregate verifier verdict for the run (the last/overall verification). */
  verifierOutput: VerifierResult | null;
  finalResult: FinalResult;
  status: "succeeded" | "failed" | "aborted";
  startedAt: number;
  finishedAt: number;
}

// --- IO --------------------------------------------------------------------

/** Persist a run record as `data/runs/<run_id>.json` (validated first). */
export function saveRunRecord(record: AgentRunRecord): void {
  AgentRunRecordSchema.parse(record);
  writeFileSync(runRecordPath(record.runId), JSON.stringify(record, null, 2) + "\n", "utf8");
}

/** Load a run record by id, or null if absent / not a Run-5 record. */
export function loadRunRecord(runId: string): AgentRunRecord | null {
  const file = runRecordPath(runId);
  if (!existsSync(file)) return null;
  try {
    const parsed = AgentRunRecordSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    return parsed as AgentRunRecord;
  } catch {
    return null;
  }
}
