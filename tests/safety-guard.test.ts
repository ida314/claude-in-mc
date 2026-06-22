import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config/index.js";
import {
  WorldGuard,
  SafetyViolationError,
  type ProtectedRegion,
  type ProposedAction,
} from "../src/safety/guard.js";

const base: ProtectedRegion = {
  name: "main base",
  dimension: "overworld",
  bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 20, z: 10 } },
};

const breakInside: ProposedAction = {
  kind: "break",
  target: { x: 5, y: 5, z: 5 },
  dimension: "overworld",
};

test("blocks destructive actions inside a protected region by default", () => {
  const guard = new WorldGuard(loadConfig({}), [base]);
  const decision = guard.evaluate(breakInside);
  assert.equal(decision.allowed, false);
  assert.equal(decision.region?.name, "main base");
  assert.throws(() => guard.assertActionAllowed(breakInside), SafetyViolationError);
});

test("allows destructive actions outside any region", () => {
  const guard = new WorldGuard(loadConfig({}), [base]);
  const outside: ProposedAction = {
    kind: "break",
    target: { x: 100, y: 5, z: 100 },
    dimension: "overworld",
  };
  assert.equal(guard.evaluate(outside).allowed, true);
});

test("non-destructive actions are always allowed by the guard", () => {
  const guard = new WorldGuard(loadConfig({}), [base]);
  const move: ProposedAction = {
    kind: "move",
    target: { x: 5, y: 5, z: 5 },
    dimension: "overworld",
  };
  assert.equal(guard.evaluate(move).allowed, true);
});

test("the destructive override permits protected breaks (disposable world)", () => {
  const cfg = loadConfig({ ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS: "true" });
  const guard = new WorldGuard(cfg, [base]);
  assert.equal(guard.evaluate(breakInside).allowed, true);
});

test("a region in another dimension does not protect the overworld point", () => {
  const netherRegion: ProtectedRegion = { ...base, dimension: "nether" };
  const guard = new WorldGuard(loadConfig({}), [netherRegion]);
  assert.equal(guard.evaluate(breakInside).allowed, true);
});
