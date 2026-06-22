/**
 * Filesystem layout for local-first agent state. All persisted data lives
 * under `data/` at the project root and is git-ignored (except scaffolding).
 */

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
/** Project root, resolved relative to this compiled/loaded module. */
export const PROJECT_ROOT = path.resolve(here, "..", "..");

export const DATA_ROOT = path.join(PROJECT_ROOT, "data");

export const DATA_DIRS = {
  skills: path.join(DATA_ROOT, "skills"),
  runs: path.join(DATA_ROOT, "runs"),
  logs: path.join(DATA_ROOT, "logs"),
  worldCache: path.join(DATA_ROOT, "world-cache"),
  config: path.join(DATA_ROOT, "config"),
} as const;

export type DataDirKey = keyof typeof DATA_DIRS;

/** Create any missing data directories. Idempotent. */
export function ensureDataDirs(): void {
  for (const dir of Object.values(DATA_DIRS)) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
}

/** Absolute path to a run's JSONL event log. */
export function runLogPath(runId: string): string {
  return path.join(DATA_DIRS.runs, `${runId}.jsonl`);
}

/** Absolute path to a run's final record snapshot. */
export function runRecordPath(runId: string): string {
  return path.join(DATA_DIRS.runs, `${runId}.json`);
}

/** Absolute path to a run's append-only protection-events log. */
export function protectionEventsPath(runId: string): string {
  return path.join(DATA_DIRS.runs, runId, "protection-events.jsonl");
}

/** Absolute path to a run's append-only structured observations log. */
export function observationsPath(runId: string): string {
  return path.join(DATA_DIRS.runs, runId, "observations.jsonl");
}

/** Absolute path to a single skill's directory in the library. */
export function skillDir(skillId: string): string {
  return path.join(DATA_DIRS.skills, skillId);
}
