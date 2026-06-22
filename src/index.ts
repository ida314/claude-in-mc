/**
 * `npm run dev` entrypoint.
 *
 * Boots the framework far enough to validate config and report status. It does
 * not connect to Minecraft or call an LLM — that arrives with the executor and
 * planner backends in later phases.
 */

import { loadConfig, auditSafety } from "./config/index.js";
import { createLogger } from "./logger/index.js";
import { ensureDataDirs, DATA_ROOT } from "./storage/paths.js";

function main(): void {
  ensureDataDirs();
  const cfg = loadConfig();
  const log = createLogger({ level: cfg.logLevel, scope: "dev" });

  log.info("claude-in-mc booting (Phase 1 foundation)");
  log.info(`Data root: ${DATA_ROOT}`);
  log.info("Minecraft target", {
    host: cfg.minecraft.host,
    port: cfg.minecraft.port,
    auth: cfg.minecraft.auth,
  });
  log.info("Features", cfg.features);
  log.info("Safety", cfg.safety);

  const warnings = auditSafety(cfg);
  for (const w of warnings) {
    if (w.level === "danger") log.error(`SAFETY: ${w.message}`);
    else log.warn(`SAFETY: ${w.message}`);
  }
  if (warnings.length === 0) {
    log.info("Safety baseline OK (protection on, destructive override off).");
  }

  log.info(
    "Ready. Try: npm run goal -- \"gather 16 oak logs\"  (dry-run by default)",
  );
}

main();
