import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig, auditSafety } from "../src/config/index.js";

test("loadConfig applies safe defaults on an empty env", () => {
  const cfg = loadConfig({});
  assert.equal(cfg.minecraft.host, "localhost");
  assert.equal(cfg.minecraft.port, 25565);
  assert.equal(cfg.minecraft.auth, "offline");
  assert.equal(cfg.limits.maxSkillRepairAttempts, 3);
  assert.equal(cfg.limits.maxGoalSteps, 20);

  // Safety-critical defaults.
  assert.equal(cfg.safety.worldProtection, true);
  assert.equal(cfg.safety.allowDestructiveProtectedActions, false);
  assert.equal(cfg.features.liveExecution, false);
  assert.equal(cfg.features.skillGeneration, false);
  assert.equal(cfg.features.baritoneBackend, false);
});

test("loadConfig parses booleans and ints from strings", () => {
  const cfg = loadConfig({
    ENABLE_LIVE_EXECUTION: "true",
    ENABLE_SKILL_GENERATION: "1",
    ENABLE_WORLD_PROTECTION: "false",
    MINECRAFT_PORT: "25575",
    MAX_GOAL_STEPS: "42",
  });
  assert.equal(cfg.features.liveExecution, true);
  assert.equal(cfg.features.skillGeneration, true);
  assert.equal(cfg.safety.worldProtection, false);
  assert.equal(cfg.minecraft.port, 25575);
  assert.equal(cfg.limits.maxGoalSteps, 42);
});

test("loadConfig rejects an out-of-range port", () => {
  assert.throws(() => loadConfig({ MINECRAFT_PORT: "99999" }));
});

test("loadConfig falls back to offline for an invalid auth value", () => {
  const cfg = loadConfig({ MINECRAFT_AUTH: "banana" });
  assert.equal(cfg.minecraft.auth, "offline");
});

test("auditSafety is quiet for the default safe config", () => {
  assert.equal(auditSafety(loadConfig({})).length, 0);
});

test("auditSafety flags the destructive override as danger", () => {
  const cfg = loadConfig({ ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS: "true" });
  const warnings = auditSafety(cfg);
  assert.ok(warnings.some((w) => w.level === "danger"));
});

test("auditSafety flags disabled world protection", () => {
  const cfg = loadConfig({ ENABLE_WORLD_PROTECTION: "false" });
  assert.ok(auditSafety(cfg).some((w) => w.level === "danger"));
});
