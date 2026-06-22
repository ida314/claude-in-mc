/** Small id helpers for goals, runs, and subgoals. */

import { randomUUID } from "node:crypto";

/** Short, sortable-ish id with a type prefix, e.g. "run_lz4k_8f3a". */
export function makeId(prefix: string): string {
  const uuid = randomUUID().replace(/-/g, "");
  return `${prefix}_${uuid.slice(0, 12)}`;
}
