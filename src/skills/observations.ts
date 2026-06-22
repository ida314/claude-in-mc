/**
 * Structured observation logging.
 *
 * After every action the agent takes, a structured snapshot of what the bot
 * could perceive — plus the action and its result — is appended to
 * `data/runs/<run_id>/observations.jsonl`. This is the durable, replayable
 * trace the planner, verifier, and repair loop reason over (and the dataset a
 * future skill-improvement pass learns from).
 */

import { appendJsonl } from "../storage/jsonl.js";
import { observationsPath } from "../storage/paths.js";
import type {
  Dimension,
  InventorySummary,
  Position,
} from "../types/index.js";
import type { NormalizedError } from "./errors.js";

/** A structured snapshot captured immediately after an action. */
export interface StructuredObservation {
  /** Unix epoch milliseconds. */
  timestamp: number;
  position?: Position;
  dimension?: Dimension;
  health?: number;
  hunger?: number;
  inventory?: InventorySummary;
  /** Currently equipped item id, if any. */
  equipped?: string | null;
  /** Nearby block id → count. */
  nearbyBlocks?: Record<string, number>;
  /** Nearby entity type → count. */
  nearbyEntities?: Record<string, number>;
  /** The task/subgoal in progress. */
  activeTask?: string;
  /** The action that was just attempted (e.g. "gatherBlock oak_log x16"). */
  lastAction?: string;
  /** Human-readable outcome of the action. */
  result?: string;
  /** Normalized error, when the action failed. */
  error?: NormalizedError;
  /** Relevant chat/log lines surfaced this tick. */
  messages?: string[];
}

/** Append one observation to a run's observations.jsonl. */
export function appendObservation(
  runId: string,
  observation: StructuredObservation,
): void {
  appendJsonl(observationsPath(runId), { runId, ...observation });
}

/**
 * Build an observation sink bound to a run id. Pass to a SkillContext so it can
 * record observations without knowing the on-disk layout.
 */
export function runObservationSink(
  runId: string,
): (observation: StructuredObservation) => void {
  return (observation) => appendObservation(runId, observation);
}

/**
 * Read back a run's observations (e.g. for inspection/verification). Returns
 * `[]` if the run has logged none.
 */
export { observationsPath };
