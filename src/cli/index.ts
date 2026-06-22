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
import { getRun, getRunEvents } from "../agent/store.js";
import { SkillStorage } from "../skills/storage.js";
import {
  addRegion,
  importRegionConfig,
  loadRegionConfig,
  regionConfigPath,
  removeRegion,
  saveRegionConfig,
  type ProtectedRegion,
} from "../safety/regions.js";
import { createProtectionService } from "../safety/factory.js";
import {
  HELP_TEXT,
  isParseError,
  parseArgs,
  type Command,
} from "./parse.js";
import type { Dimension, Position } from "../types/index.js";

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
  const skills = new SkillStorage().list();
  if (skills.length === 0) {
    console.log("No skills in the library yet. (data/skills is empty.)");
    return;
  }
  console.log(`Skills (${skills.length}):`);
  for (const s of skills) {
    const fails = s.failureHistory.length;
    console.log(
      `  ${s.id}  [${s.status} v${s.version}]  failures=${fails}  — ${s.description}`,
    );
  }
}

function cmdSkillsShow(skillId: string): void {
  const storage = new SkillStorage();
  const skill = storage.load(skillId);
  if (!skill) {
    console.error(`No skill found with id: ${skillId}`);
    process.exitCode = 1;
    return;
  }
  const { implementation, ...meta } = skill;
  console.log(JSON.stringify(meta, null, 2));
  const versions = storage.listVersions(skillId);
  console.log(`\nVersions: ${versions.length ? versions.map((v) => `v${v}`).join(", ") : "(none)"}`);
  console.log(`\nimplementation.ts (${implementation.split("\n").length} lines):\n`);
  console.log(implementation);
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

function fmt(p: Position): string {
  return `${p.x},${p.y},${p.z}`;
}

function cmdProtectAdd(region: ProtectedRegion): void {
  ensureDataDirs();
  const config = loadRegionConfig();
  const updated = addRegion(config, region);
  saveRegionConfig(updated);
  console.log(
    `Added protected region "${region.name}" (${region.dimension}) ` +
      `${fmt(region.min)} -> ${fmt(region.max)}`,
  );
  console.log(`Saved to ${regionConfigPath()}`);
}

function cmdProtectList(): void {
  const config = loadRegionConfig();
  if (config.regions.length === 0) {
    console.log(
      "No protected regions defined yet. Built-in protected block types still apply.",
    );
    console.log(`(Add regions in ${regionConfigPath()} or via protect:add.)`);
    return;
  }
  console.log(`Protected regions (${config.regions.length}):`);
  for (const r of config.regions) {
    const tags = r.tags?.length ? `  tags=[${r.tags.join(", ")}]` : "";
    console.log(`  ${r.name} [${r.dimension}]  ${fmt(r.min)} -> ${fmt(r.max)}${tags}`);
    if (r.notes) console.log(`      ${r.notes}`);
  }
}

function cmdProtectRemove(regionName: string): void {
  const config = loadRegionConfig();
  const { config: updated, removed } = removeRegion(config, regionName);
  if (!removed) {
    console.error(`No protected region named "${regionName}".`);
    process.exitCode = 1;
    return;
  }
  saveRegionConfig(updated);
  console.log(`Removed protected region "${regionName}".`);
}

function cmdProtectCheck(position: Position, dimension: Dimension): void {
  const cfg = loadConfig();
  const service = createProtectionService(cfg);
  const protectedPos = service.isPositionProtected(position, dimension);
  const decision = service.canBreakBlock(
    { name: "stone", position },
    { dimension, action: "protect:check" },
  );
  console.log(`Position ${fmt(position)} in ${dimension}:`);
  console.log(`  inside protected region: ${protectedPos}`);
  console.log(`  break a generic block here: ${service.explainDecision(decision)}`);
  if (service.protectionDisabled) {
    console.log(
      "  NOTE: protection is currently BYPASSED by config + run options.",
    );
  }
}

function cmdProtectImport(file: string, mode: "merge" | "replace"): void {
  ensureDataDirs();
  const current = loadRegionConfig();
  let result;
  try {
    result = importRegionConfig(current, file, mode);
  } catch (err) {
    console.error(`Failed to import "${file}": ${(err as Error).message}`);
    process.exitCode = 1;
    return;
  }
  saveRegionConfig(result.config);
  console.log(
    `Imported ${result.imported} region(s) from ${file} (mode: ${mode}). ` +
      `Library now has ${result.config.regions.length}.`,
  );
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
    case "skills:show":
      cmdSkillsShow(command.skillId);
      return;
    case "runs:show":
      cmdRunsShow(command.runId);
      return;
    case "protect:add":
      cmdProtectAdd(command.region);
      return;
    case "protect:list":
      cmdProtectList();
      return;
    case "protect:remove":
      cmdProtectRemove(command.regionName);
      return;
    case "protect:check":
      cmdProtectCheck(command.position, command.dimension);
      return;
    case "protect:import":
      cmdProtectImport(command.file, command.mode);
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
