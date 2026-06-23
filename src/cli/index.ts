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
import { runAgentGoal } from "../agent/loop.js";
import { loadRunRecord } from "../agent/runRecord.js";
import { createLlmClient } from "../llm/index.js";
import { makeSkillGenerator, type SkillGenerator } from "../skills/generator.js";
import { getRun, getRunEvents } from "../agent/store.js";
import { SkillStorage } from "../skills/storage.js";
import {
  BUILTIN_SKILLS,
  builtinById,
  runSelfTest,
} from "../skills/builtins/index.js";
import { scanForUnsafeCode } from "../skills/sandbox.js";
import type { SkillArtifact, SkillArtifactMeta } from "../skills/types.js";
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

async function cmdGoal(text: string): Promise<void> {
  const cfg = loadConfig();
  const logger = createLogger({ level: cfg.logLevel, scope: "agent" });
  if (!cfg.features.liveExecution) {
    logger.info("ENABLE_LIVE_EXECUTION=false — mock/dry-run: planning + mock skill execution only.");
  }

  // Skill generation is opt-in. When enabled, author candidates against the
  // configured (local or cloud) OpenAI-compatible endpoint; the loop still gates
  // every candidate through static validation + the sandbox before running it.
  let skillGenerator: SkillGenerator | undefined;
  if (cfg.features.skillGeneration) {
    logger.info(`ENABLE_SKILL_GENERATION=true — unmatched subgoals may generate skills via ${cfg.llm.model}.`);
    skillGenerator = makeSkillGenerator({ client: createLlmClient(cfg) });
  }

  const run = await runAgentGoal({
    goalText: text,
    config: cfg,
    logger,
    ...(skillGenerator ? { skillGenerator } : {}),
  });

  const fr = run.finalResult;
  const genNeeded = run.attempts.filter((a) => a.skillGenerationNeeded).length;
  console.log(
    `\nRun ${run.runId}: ${run.status} (${run.goalKind} goal via ${run.planner}, ${run.mode} execution)`,
  );
  console.log(`  subgoals: ${fr.subgoalsSucceeded}/${fr.subgoalsTotal} verified — ${fr.reason}`);
  console.log(`  selected skills: ${run.selectedSkills.length ? run.selectedSkills.join(", ") : "(none)"}`);
  if (genNeeded > 0) {
    console.log(`  skill generation needed for ${genNeeded} subgoal(s) (ENABLE_SKILL_GENERATION=${cfg.features.skillGeneration}).`);
  }
  console.log(`  observations: ${run.observations.length}, protection events: ${run.protectionEvents.length}`);
  console.log(`Record: ${DATA_DIRS.runs}/${run.runId}.json  (npm run runs:show ${run.runId})`);
}

/**
 * Merge on-disk skills with the in-code built-ins (disk wins on id collision),
 * tagging each so the source is visible.
 */
function mergedSkillList(storage: SkillStorage): Array<{ meta: SkillArtifactMeta; builtin: boolean }> {
  const onDisk = storage.list();
  const diskIds = new Set(onDisk.map((s) => s.id));
  const out: Array<{ meta: SkillArtifactMeta; builtin: boolean }> = onDisk.map((meta) => ({
    meta,
    builtin: false,
  }));
  for (const s of BUILTIN_SKILLS) {
    if (diskIds.has(s.id)) continue;
    const { implementation: _impl, ...meta } = s;
    out.push({ meta, builtin: true });
  }
  return out.sort((a, b) => a.meta.name.localeCompare(b.meta.name));
}

/** Resolve a skill by id: on-disk first, then the in-code built-ins. */
function resolveSkill(storage: SkillStorage, id: string): { skill: SkillArtifact; builtin: boolean } | null {
  const onDisk = storage.load(id);
  if (onDisk) return { skill: onDisk, builtin: false };
  const builtin = builtinById(id);
  return builtin ? { skill: builtin, builtin: true } : null;
}

function cmdSkillsList(): void {
  ensureDataDirs();
  const entries = mergedSkillList(new SkillStorage());
  if (entries.length === 0) {
    console.log("No skills in the library yet. (data/skills is empty.)");
    return;
  }
  console.log(`Skills (${entries.length}):`);
  for (const { meta, builtin } of entries) {
    const fails = meta.failureHistory.length;
    const tag = builtin ? " (built-in)" : "";
    console.log(
      `  ${meta.id}  [${meta.status} v${meta.version}]  failures=${fails}${tag}  — ${meta.description}`,
    );
  }
}

function cmdSkillsShow(skillId: string): void {
  const storage = new SkillStorage();
  const resolved = resolveSkill(storage, skillId);
  if (!resolved) {
    console.error(`No skill found with id: ${skillId}`);
    process.exitCode = 1;
    return;
  }
  const { skill, builtin } = resolved;
  const { implementation, ...meta } = skill;
  console.log(`${skill.id}  [${skill.status} v${skill.version}]${builtin ? "  (built-in)" : ""}`);
  console.log(`${skill.description}\n`);

  console.log("Verifier:");
  console.log(`  ${skill.successVerifier}`);

  console.log("\nPreconditions:");
  for (const p of skill.preconditions.length ? skill.preconditions : ["(none)"]) {
    console.log(`  - ${p}`);
  }

  console.log(`\nFailure history (${skill.failureHistory.length}):`);
  if (skill.failureHistory.length === 0) {
    console.log("  (none)");
  } else {
    for (const f of skill.failureHistory) {
      console.log(`  - [v${f.version}] ${f.code}: ${f.message} (${new Date(f.timestamp).toISOString()})`);
    }
  }

  const versions = builtin ? [] : storage.listVersions(skillId);
  console.log(`\nVersions: ${versions.length ? versions.map((v) => `v${v}`).join(", ") : builtin ? "(built-in, in-code)" : "(none)"}`);

  console.log("\nMetadata:");
  console.log(JSON.stringify(meta, null, 2));
  console.log(`\nimplementation.ts (${implementation.split("\n").length} lines):\n`);
  console.log(implementation);
}

async function cmdSkillsTest(skillId: string): Promise<void> {
  const storage = new SkillStorage();
  const resolved = resolveSkill(storage, skillId);
  if (!resolved) {
    console.error(`No skill found with id: ${skillId}`);
    process.exitCode = 1;
    return;
  }
  const { skill } = resolved;
  console.log(`Testing ${skill.id} [${skill.status} v${skill.version}]`);

  // Always run the static unsafe-code screen — it needs no execution.
  const scan = scanForUnsafeCode(skill.implementation);
  console.log(`  unsafe-code screen: ${scan.safe ? "PASS" : "FAIL"}`);
  if (!scan.safe) {
    for (const v of scan.violations) console.log(`    - ${v}`);
    process.exitCode = 1;
    return;
  }

  const test = runSelfTest(skillId);
  if (!test) {
    console.log(
      "  no executable self-test registered. Live execution / sandboxed run of\n" +
        "  arbitrary stored skills arrives with the Mineflayer executor; for now\n" +
        "  static validation + the declared verifier above are the available checks.",
    );
    return;
  }

  const result = await test;
  const v = result.verification;
  console.log(`  verifier: ${v.success ? "PASS" : "FAIL"} (score ${v.score.toFixed(2)}${v.usedLlm ? ", used LLM" : ""})`);
  for (const r of v.reasons) console.log(`    · ${r}`);
  if (v.missingRequirements.length) {
    console.log(`  missing: ${v.missingRequirements.join("; ")}`);
  }
  console.log(`  protection events: ${result.protectionEvents.length}`);

  const p = result.promotion;
  const verb = p.markedUnsafe ? "MARKED UNSAFE" : p.promoted ? "PROMOTABLE" : "BLOCKED";
  console.log(`  promotion (from draft): ${verb} -> ${p.to}`);
  for (const r of p.reasons) console.log(`    · ${r}`);

  if (!v.success || p.markedUnsafe) process.exitCode = 1;
}

function cmdRunsShow(runId: string): void {
  // Prefer the rich Run-5 record; fall back to the legacy Phase-1 run record.
  const record = loadRunRecord(runId);
  if (record) {
    console.log(JSON.stringify(record, null, 2));
    return;
  }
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

export async function dispatch(command: Command): Promise<void> {
  switch (command.name) {
    case "help":
      console.log(HELP_TEXT);
      return;
    case "dev":
      printStatus();
      return;
    case "goal":
      await cmdGoal(command.text);
      return;
    case "skills:list":
      cmdSkillsList();
      return;
    case "skills:show":
      cmdSkillsShow(command.skillId);
      return;
    case "skills:test":
      await cmdSkillsTest(command.skillId);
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

export async function main(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv);
  if (isParseError(parsed)) {
    console.error(`Error: ${parsed.error}\n`);
    console.log(HELP_TEXT);
    process.exitCode = 2;
    return;
  }
  await dispatch(parsed);
}

// Run when invoked directly (tsx src/cli/index.ts ...).
void main(process.argv.slice(2));
