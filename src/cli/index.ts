/**
 * CLI command dispatch for the agent shell.
 *
 * Phase 1 wires real structure (config load, safety audit, planning, run
 * persistence, library/run reads) to mock execution. Nothing here acts in a
 * live world.
 */

import { loadConfig, auditSafety } from "../config/index.js";
import { createLogger } from "../logger/index.js";
import { DATA_DIRS, ensureDataDirs } from "../storage/paths.js";
import { runGoal } from "../agent/runner.js";
import { getRun, getRunEvents, listSkills } from "../agent/store.js";
import {
  HELP_TEXT,
  isParseError,
  parseArgs,
  type Command,
} from "./parse.js";

/** Print the active config and any safety warnings. Never prints secrets. */
function printStatus(): void {
  const cfg = loadConfig();
  const log = createLogger({ level: cfg.logLevel, scope: "cli" });

  log.info("claude-in-mc status", {
    minecraft: {
      host: cfg.minecraft.host,
      port: cfg.minecraft.port,
      auth: cfg.minecraft.auth,
      // username intentionally omitted from logs (may identify an account)
    },
    llm: { baseUrl: cfg.llm.baseUrl, model: cfg.llm.model, apiKey: cfg.llm.apiKey ? "set" : "unset" },
    features: cfg.features,
    safety: cfg.safety,
    limits: cfg.limits,
  });

  for (const w of auditSafety(cfg)) {
    if (w.level === "danger") log.error(`SAFETY: ${w.message}`);
    else log.warn(`SAFETY: ${w.message}`);
  }

  if (!cfg.features.liveExecution) {
    log.info("Live execution is OFF — goals will dry-run (plan only).");
  }
}

function cmdGoal(text: string): void {
  const cfg = loadConfig();
  const logger = createLogger({ level: cfg.logLevel, scope: "agent" });
  const run = runGoal({ goalText: text, config: cfg, logger });
  // Human summary to stdout.
  console.log(
    `\nRun ${run.id}: ${run.status} (${run.goal.kind} goal, ${run.plan?.subgoals.length ?? 0} subgoals)`,
  );
  console.log(`Record: ${DATA_DIRS.runs}/${run.id}.json`);
}

function cmdSkillsList(): void {
  ensureDataDirs();
  const skills = listSkills();
  if (skills.length === 0) {
    console.log("No skills in the library yet. (data/skills is empty.)");
    return;
  }
  console.log(`Skills (${skills.length}):`);
  for (const s of skills) {
    const rate = s.stats.attempts
      ? `${Math.round((s.stats.successes / s.stats.attempts) * 100)}%`
      : "n/a";
    console.log(
      `  ${s.name}  [${s.status} v${s.version}]  success=${rate}  — ${s.description}`,
    );
  }
}

function cmdRunsShow(runId: string): void {
  const run = getRun(runId);
  if (!run) {
    console.error(`No run found with id: ${runId}`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(run, null, 2));
  const events = getRunEvents(runId);
  if (events.length) {
    console.log(`\nEvent log (${events.length} entries): ${DATA_DIRS.runs}/${runId}.jsonl`);
  }
}

export function dispatch(command: Command): void {
  switch (command.name) {
    case "help":
      console.log(HELP_TEXT);
      return;
    case "dev":
      printStatus();
      return;
    case "goal":
      cmdGoal(command.text);
      return;
    case "skills:list":
      cmdSkillsList();
      return;
    case "runs:show":
      cmdRunsShow(command.runId);
      return;
  }
}

export function main(argv: string[]): void {
  const parsed = parseArgs(argv);
  if (isParseError(parsed)) {
    console.error(`Error: ${parsed.error}\n`);
    console.log(HELP_TEXT);
    process.exitCode = 2;
    return;
  }
  dispatch(parsed);
}

// Run when invoked directly (tsx src/cli/index.ts ...).
main(process.argv.slice(2));
