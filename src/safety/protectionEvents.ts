/**
 * Per-run protection event log.
 *
 * Every denied break/place attempt and every protection bypass is appended to
 * `data/runs/<run_id>/protection-events.jsonl` so a run's safety behavior is
 * auditable after the fact.
 */

import { appendJsonl } from "../storage/jsonl.js";
import { protectionEventsPath } from "../storage/paths.js";
import type { ProtectionEvent } from "./protectionService.js";

/** Append one protection event to a run's protection-events.jsonl. */
export function appendProtectionEvent(
  runId: string,
  event: ProtectionEvent,
): void {
  appendJsonl(protectionEventsPath(runId), { runId, ...event });
}

/**
 * Build a `recordEvent` sink bound to a run id. Pass to ProtectionService so it
 * persists denials/bypasses without knowing about the filesystem layout.
 */
export function runProtectionSink(
  runId: string,
): (event: ProtectionEvent) => void {
  return (event) => appendProtectionEvent(runId, event);
}
