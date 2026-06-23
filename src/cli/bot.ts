/**
 * `npm run bot` — connect a live Mineflayer bot and (optionally) run a goal.
 *
 *   npm run bot                       # connect, report status, idle until Ctrl-C
 *   npm run bot -- "gather 16 oak logs"   # connect and run a goal live
 *
 * Live execution is REFUSED unless ENABLE_LIVE_EXECUTION=true. Connection
 * targets are read from MINECRAFT_HOST/PORT/USERNAME/AUTH. Every destructive
 * action still routes through the ProtectionService; observations and protection
 * events are written to data/runs/<run_id>/.
 */

import { loadConfig, auditSafety } from "../config/index.js";
import { createLogger } from "../logger/index.js";
import { ensureDataDirs } from "../storage/paths.js";
import { runAgentGoal } from "../agent/loop.js";
import { createLlmClient } from "../llm/index.js";
import { makeSkillGenerator, type SkillGenerator } from "../skills/generator.js";
import { BUILTIN_IMPL_BY_ID } from "../skills/builtins/index.js";
import {
  LiveBot,
  LiveSkillRunner,
  assertLiveExecutionEnabled,
} from "../live/index.js";

export async function runBot(argv: string[]): Promise<void> {
  const cfg = loadConfig();
  const logger = createLogger({ level: cfg.logLevel, scope: "bot" });

  try {
    assertLiveExecutionEnabled(cfg);
  } catch (err) {
    logger.error((err as Error).message);
    process.exitCode = 1;
    return;
  }

  // Surface dangerous flag combinations before we touch the world.
  for (const w of auditSafety(cfg)) {
    if (w.level === "danger") logger.error(`SAFETY: ${w.message}`);
    else logger.warn(`SAFETY: ${w.message}`);
  }

  ensureDataDirs();

  const reconnectAttempts = Number(process.env.MC_RECONNECT_ATTEMPTS ?? 0);
  const bot = new LiveBot(cfg, {
    logger,
    ...(Number.isFinite(reconnectAttempts) && reconnectAttempts > 0
      ? { reconnectAttempts }
      : {}),
  });

  try {
    await bot.connect();
  } catch (err) {
    logger.error(`Failed to connect: ${(err as Error).message}`);
    process.exitCode = 1;
    return;
  }

  const goalText = argv.join(" ").trim();
  if (!goalText) {
    logger.info("Connected. No goal supplied — idling. Press Ctrl-C to disconnect.");
    await idleUntilSignal(() => bot.disconnect());
    return;
  }

  let skillGenerator: SkillGenerator | undefined;
  if (cfg.features.skillGeneration) {
    logger.info(`ENABLE_SKILL_GENERATION=true — unmatched subgoals may generate skills via ${cfg.llm.model}.`);
    skillGenerator = makeSkillGenerator({ client: createLlmClient(cfg) });
  }

  logger.info(`Running goal live: "${goalText}"`);
  const run = await runAgentGoal({
    goalText,
    config: cfg,
    logger,
    runner: new LiveSkillRunner(BUILTIN_IMPL_BY_ID),
    makeContext: ({ protection, observationSink, goalId }) =>
      bot.makeContext(protection, { observationSink, goalId }),
    ...(skillGenerator ? { skillGenerator } : {}),
  });

  const fr = run.finalResult;
  console.log(`\nRun ${run.runId}: ${run.status} (${run.mode} execution)`);
  console.log(`  subgoals: ${fr.subgoalsSucceeded}/${fr.subgoalsTotal} verified — ${fr.reason}`);
  console.log(`  observations: ${run.observations.length}, protection events: ${run.protectionEvents.length}`);

  bot.disconnect();
}

/** Resolve on SIGINT/SIGTERM, running `onSignal` once before resolving. */
function idleUntilSignal(onSignal: () => void): Promise<void> {
  return new Promise<void>((resolve) => {
    const handler = (): void => {
      onSignal();
      resolve();
    };
    process.once("SIGINT", handler);
    process.once("SIGTERM", handler);
  });
}

void runBot(process.argv.slice(2));
