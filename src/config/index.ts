/**
 * Configuration loading and validation.
 *
 * Config is sourced from environment variables (see `.env.example`). Secrets
 * (API keys, account names, server IPs) live only in the process environment
 * and are never persisted or logged in full. The loader is pure — it takes an
 * env record so it can be unit-tested without mutating `process.env`.
 */

import { z } from "zod";

/** Coerce common truthy/falsy string spellings into a boolean. */
const boolFromEnv = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === "") return def;
      return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
    });

/** Parse an integer env var with a default and sane bounds. */
const intFromEnv = (def: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? def : Number(v)))
    .pipe(z.number().int().min(min).max(max));

const strFromEnv = (def: string) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === "" ? def : v));

export const ConfigSchema = z.object({
  minecraft: z.object({
    host: z.string(),
    port: z.number().int().min(1).max(65535),
    username: z.string(),
    auth: z.enum(["offline", "microsoft"]),
  }),
  llm: z.object({
    baseUrl: z.string().url(),
    apiKey: z.string(), // may be empty for local servers
    model: z.string(),
  }),
  embedding: z.object({
    baseUrl: z.string().url(),
    model: z.string(),
  }),
  limits: z.object({
    maxSkillRepairAttempts: z.number().int().min(0).max(20),
    maxGoalSteps: z.number().int().min(1).max(500),
  }),
  features: z.object({
    skillGeneration: z.boolean(),
    liveExecution: z.boolean(),
    baritoneBackend: z.boolean(),
  }),
  safety: z.object({
    worldProtection: z.boolean(),
    allowDestructiveProtectedActions: z.boolean(),
  }),
  logLevel: z.enum(["debug", "info", "warn", "error"]),
});

export type Config = z.infer<typeof ConfigSchema>;

export type EnvRecord = Record<string, string | undefined>;

/**
 * Build and validate a Config from an environment record.
 * Throws a ZodError with all problems if validation fails.
 */
export function loadConfig(env: EnvRecord = process.env): Config {
  const raw = {
    minecraft: {
      host: strFromEnv("localhost").parse(env.MINECRAFT_HOST),
      port: intFromEnv(25565, 1, 65535).parse(env.MINECRAFT_PORT),
      username: strFromEnv("Agent").parse(env.MINECRAFT_USERNAME),
      auth: z
        .enum(["offline", "microsoft"])
        .catch("offline")
        .parse((env.MINECRAFT_AUTH ?? "offline").toLowerCase()),
    },
    llm: {
      baseUrl: strFromEnv("http://localhost:1234/v1").parse(env.LLM_BASE_URL),
      apiKey: env.LLM_API_KEY ?? "",
      model: strFromEnv("local-model").parse(env.LLM_MODEL),
    },
    embedding: {
      baseUrl: strFromEnv("http://localhost:1234/v1").parse(
        env.EMBEDDING_BASE_URL,
      ),
      model: strFromEnv("text-embedding-nomic-embed-text-v1.5").parse(
        env.EMBEDDING_MODEL,
      ),
    },
    limits: {
      maxSkillRepairAttempts: intFromEnv(3, 0, 20).parse(
        env.MAX_SKILL_REPAIR_ATTEMPTS,
      ),
      maxGoalSteps: intFromEnv(20, 1, 500).parse(env.MAX_GOAL_STEPS),
    },
    features: {
      skillGeneration: boolFromEnv(false).parse(env.ENABLE_SKILL_GENERATION),
      liveExecution: boolFromEnv(false).parse(env.ENABLE_LIVE_EXECUTION),
      baritoneBackend: boolFromEnv(false).parse(env.ENABLE_BARITONE_BACKEND),
    },
    safety: {
      worldProtection: boolFromEnv(true).parse(env.ENABLE_WORLD_PROTECTION),
      allowDestructiveProtectedActions: boolFromEnv(false).parse(
        env.ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS,
      ),
    },
    logLevel: z
      .enum(["debug", "info", "warn", "error"])
      .catch("info")
      .parse((env.LOG_LEVEL ?? "info").toLowerCase()),
  } satisfies Config;

  return ConfigSchema.parse(raw);
}

/**
 * A safety warning surfaced from a config (non-fatal). The CLI prints these so
 * an operator can't silently run with a dangerous combination of flags.
 */
export interface SafetyWarning {
  level: "warn" | "danger";
  message: string;
}

/**
 * Inspect a config for unsafe flag combinations. Returns warnings rather than
 * throwing, so callers decide whether to proceed (the destructive combination
 * is intended only for disposable test worlds).
 */
export function auditSafety(cfg: Config): SafetyWarning[] {
  const warnings: SafetyWarning[] = [];

  if (cfg.safety.allowDestructiveProtectedActions) {
    warnings.push({
      level: "danger",
      message:
        "ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS is true — the agent may dismantle/mine/path through protected regions. Use ONLY on a disposable test world you can lose.",
    });
    if (cfg.safety.worldProtection) {
      warnings.push({
        level: "warn",
        message:
          "Both ENABLE_WORLD_PROTECTION and ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS are true; the destructive override takes precedence inside protected regions.",
      });
    }
  }

  if (!cfg.safety.worldProtection) {
    warnings.push({
      level: "danger",
      message:
        "ENABLE_WORLD_PROTECTION is false — no base/build protection is active. Not recommended on shared or survival worlds.",
    });
  }

  if (cfg.features.liveExecution && cfg.features.skillGeneration) {
    warnings.push({
      level: "warn",
      message:
        "Live execution AND skill generation are both enabled. Newly generated skills will be able to act in the world after verification.",
    });
  }

  return warnings;
}
