/**
 * Read-side access to the local skill library and run history.
 *
 * Phase 1 stores each skill's metadata as `data/skills/<id>.json` and each
 * run as `data/runs/<id>.json`, with an append-only `data/runs/<id>.jsonl`
 * event log. This module only reads; the write path lands with the executor.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";

import { DATA_DIRS, runRecordPath } from "../storage/paths.js";
import { readJsonl } from "../storage/jsonl.js";
import { SkillMetadataSchema, AgentRunSchema } from "../schemas.js";
import type { SkillMetadata, AgentRun } from "../types/index.js";

/** List all skills in the library, sorted by name. Skips invalid files. */
export function listSkills(): SkillMetadata[] {
  if (!existsSync(DATA_DIRS.skills)) return [];
  const out: SkillMetadata[] = [];
  for (const file of readdirSync(DATA_DIRS.skills)) {
    if (!file.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(
        readFileSync(`${DATA_DIRS.skills}/${file}`, "utf8"),
      );
      out.push(SkillMetadataSchema.parse(raw));
    } catch {
      // Ignore malformed/non-skill json so `skills:list` stays robust.
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Load a single run record by id, or null if absent/invalid. */
export function getRun(runId: string): AgentRun | null {
  const file = runRecordPath(runId);
  if (!existsSync(file)) return null;
  try {
    return AgentRunSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/** Read a run's append-only event log lines. */
export function getRunEvents(runId: string): unknown[] {
  return readJsonl(`${DATA_DIRS.runs}/${runId}.jsonl`);
}
