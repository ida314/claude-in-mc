/**
 * Phase-1 mock planner + runner.
 *
 * This produces a *real* run record and plan structure, but does NOT touch a
 * live bot or call an LLM yet. With `ENABLE_LIVE_EXECUTION=false` (the default)
 * every run is a dry-run: it plans, records, and reports without acting in the
 * world. Later phases replace the mock decomposition/execution while keeping
 * this persistence + safety contract intact.
 */

import { writeFileSync } from "node:fs";

import type { Config } from "../config/index.js";
import type { Logger } from "../logger/index.js";
import type { AgentPlan, AgentRun, SkillGoal, Subgoal } from "../types/index.js";
import { makeId } from "./ids.js";
import { parseGoal } from "./goalParser.js";
import { ensureDataDirs, runRecordPath, runLogPath } from "../storage/paths.js";
import { appendJsonl } from "../storage/jsonl.js";
import { createProtectionService } from "../safety/factory.js";
import { runProtectionSink } from "../safety/protectionEvents.js";

/** Deterministic mock decomposition of a goal into subgoals. */
function planFor(goal: SkillGoal, now: number): AgentPlan {
  const subgoals: Subgoal[] = [];
  const add = (description: string, successCriteria: string): string => {
    const id = makeId("sub");
    const dependsOn = subgoals.length
      ? [subgoals[subgoals.length - 1]!.id]
      : [];
    subgoals.push({
      id,
      description,
      status: "pending",
      successCriteria,
      dependsOn,
    });
    return id;
  };

  if (goal.kind === "concrete" && goal.target?.item) {
    const qty = goal.target.quantity ?? 1;
    const item = goal.target.item;
    add(
      `Locate a source of ${item}`,
      `bot is within reach of at least one ${item} source`,
    );
    add(
      `Acquire ${qty} ${item}`,
      `inventory contains >= ${qty} ${item}`,
    );
    add(
      `Verify inventory holds ${qty} ${item}`,
      `deterministic inventory check passes for ${qty} ${item}`,
    );
  } else {
    add(
      `Interpret the fuzzy goal: "${goal.text}"`,
      "an LLM-judged design brief exists",
    );
    add("Decompose into buildable/achievable steps", "ordered subplan exists");
    add(
      "Execute steps and self-verify against the brief",
      "LLM verifier confidence >= threshold",
    );
  }

  return {
    goalId: goal.id,
    rationale:
      goal.kind === "concrete"
        ? "Concrete goal: deterministic locate -> acquire -> verify."
        : "Fuzzy goal: interpret -> decompose -> execute -> LLM-verify.",
    subgoals,
    createdAt: now,
  };
}

export interface RunGoalOptions {
  /** Raw user goal text. */
  goalText: string;
  config: Config;
  logger: Logger;
  /** Override the clock for tests. */
  now?: number;
  /**
   * Explicit per-run request to disable world protection. Only takes effect if
   * config also sets ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS (two-key override).
   */
  disableProtection?: boolean;
}

/**
 * Plan and (dry-)run a goal, persisting a run record and JSONL event log.
 * Returns the completed AgentRun. In Phase 1 this never acts in the world.
 */
export function runGoal(opts: RunGoalOptions): AgentRun {
  const now = opts.now ?? Date.now();
  ensureDataDirs();

  const goal = parseGoal(opts.goalText, now);
  const plan = planFor(goal, now);
  const runId = makeId("run");
  const logPath = runLogPath(runId);
  const log = opts.logger.child(`run:${runId}`);

  const live = opts.config.features.liveExecution;
  const run: AgentRun = {
    id: runId,
    goal,
    plan,
    status: "running",
    startedAt: now,
    results: [],
    liveExecution: live,
    events: [],
  };

  const event = (message: string, context?: Record<string, unknown>): void => {
    run.events.push(message);
    appendJsonl(logPath, {
      timestamp: new Date(now).toISOString(),
      runId,
      message,
      ...(context ? { context } : {}),
    });
    log.info(message, context);
  };

  event(`Parsed goal as ${goal.kind}`, { goalId: goal.id, text: goal.text });
  event(`Planned ${plan.subgoals.length} subgoal(s)`);

  // Build the protection layer for this run and record its posture. Even
  // though Phase 1 has no executor, the run log must clearly state whether
  // protection is active so disabled-protection runs are auditable.
  const protection = createProtectionService(opts.config, {
    disableProtection: opts.disableProtection ?? false,
    recordEvent: runProtectionSink(runId),
  });
  if (protection.protectionDisabled) {
    event(
      "WORLD PROTECTION DISABLED for this run (config override + run option). " +
        "Destructive actions in protected regions are permitted — disposable world only.",
    );
  } else {
    event("World protection ACTIVE — destructive actions are guarded by ProtectionService.");
  }

  if (!live) {
    event(
      "ENABLE_LIVE_EXECUTION=false — dry run only; no world actions performed.",
    );
    run.status = "succeeded";
  } else {
    // Phase 1 has no executor wired up yet; refuse rather than pretend.
    event(
      "Live execution requested but no executor backend is wired up in Phase 1.",
    );
    run.status = "aborted";
  }

  run.finishedAt = opts.now ?? Date.now();
  writeFileSync(runRecordPath(runId), JSON.stringify(run, null, 2), "utf8");
  event(`Run finished with status: ${run.status}`);
  return run;
}
