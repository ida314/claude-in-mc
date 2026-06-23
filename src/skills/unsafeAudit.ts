/**
 * Audit log for rejected unsafe skill code.
 *
 * Every time static validation refuses to run generated/repaired code, that
 * attempt is recorded here — both to the logger and (optionally) to an
 * append-only JSONL audit trail under `data/skills/`. This is a security
 * requirement: unsafe attempts must never be silently dropped, so an operator
 * can review what the model tried to do.
 */

import path from "node:path";

import { appendJsonl } from "../storage/jsonl.js";
import { DATA_DIRS } from "../storage/paths.js";
import type { Logger } from "../logger/index.js";

/** One rejected unsafe-code attempt. */
export interface UnsafeAttempt {
  timestamp: number;
  /** Where the attempt came from. */
  phase: "generation" | "repair";
  /** Proposed skill name/id (best-effort; may be a draft name). */
  skill: string;
  /** Distinct static-validation violations that caused the rejection. */
  violations: string[];
  /** A short, truncated excerpt of the offending source for context. */
  sourceExcerpt: string;
}

/** Absolute path to the append-only unsafe-attempts audit log. */
export function unsafeAttemptsPath(): string {
  return path.join(DATA_DIRS.skills, "_unsafe-attempts.jsonl");
}

export interface RecordUnsafeOptions {
  /** Persist to the JSONL audit trail. Default false (tests pass false). */
  persist?: boolean;
  /** Logger to warn through. */
  logger?: Logger;
}

/**
 * Record a rejected unsafe-code attempt. Always logs a warning (when a logger is
 * given); optionally appends to the durable audit trail. Never throws — a failing
 * audit sink must not crash the agent.
 */
export function recordUnsafeAttempt(
  attempt: UnsafeAttempt,
  opts: RecordUnsafeOptions = {},
): void {
  opts.logger?.warn(
    `UNSAFE skill code rejected (${attempt.phase}) for "${attempt.skill}": ${attempt.violations.join("; ")}`,
  );
  if (opts.persist) {
    try {
      appendJsonl(unsafeAttemptsPath(), attempt);
    } catch {
      // An audit-sink failure must never crash the agent.
    }
  }
}

/** Build an {@link UnsafeAttempt} with a safely-truncated source excerpt. */
export function makeUnsafeAttempt(input: {
  phase: UnsafeAttempt["phase"];
  skill: string;
  violations: string[];
  source: string;
  now?: number;
}): UnsafeAttempt {
  const excerpt = input.source.replace(/\s+/g, " ").trim().slice(0, 280);
  return {
    timestamp: input.now ?? Date.now(),
    phase: input.phase,
    skill: input.skill,
    violations: input.violations,
    sourceExcerpt: excerpt,
  };
}
