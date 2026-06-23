import { test } from "node:test";
import assert from "node:assert/strict";

import { MockWorldOracle } from "../src/world/index.js";

const ORIGIN = { x: 0, y: 64, z: 0 };

test("getSeedInfo reports a mock provider with an unknown seed", async () => {
  const oracle = new MockWorldOracle();
  const info = await oracle.getSeedInfo();
  assert.equal(info.seedKnown, false);
  assert.equal(info.source, "mock");
  assert.deepEqual(info.dimensions, ["overworld", "nether", "end"]);
  assert.match(info.notes, /hint|verify/i);
});

test("getNearestBiome returns a deterministic, low-confidence hint", async () => {
  const oracle = new MockWorldOracle();
  const a = await oracle.getNearestBiome("jungle", ORIGIN);
  const b = await oracle.getNearestBiome("jungle", ORIGIN);
  assert.ok(a);
  assert.equal(a.biome, "jungle");
  assert.equal(a.confidence, "approximate");
  assert.equal(a.source, "mock");
  assert.ok(a.distance > 0);
  // Deterministic: same query → same answer.
  assert.deepEqual(a, b);
});

test("getNearestBiome returns null for a biome it does not know", async () => {
  const oracle = new MockWorldOracle();
  assert.equal(await oracle.getNearestBiome("mushroom_fields", ORIGIN), null);
});

test("two oracles with the same seed agree (swap-in-a-real-tool determinism)", async () => {
  const a = new MockWorldOracle({ seed: "1234" });
  const b = new MockWorldOracle({ seed: "1234" });
  const ha = await a.getNearestStructure("village", ORIGIN);
  const hb = await b.getNearestStructure("village", ORIGIN);
  assert.deepEqual(ha, hb);
});

test("getResourceHint encodes ore Y-bands and a branch-mine strategy", async () => {
  const oracle = new MockWorldOracle();
  const hint = await oracle.getResourceHint("diamond", ORIGIN);
  assert.ok(hint);
  assert.equal(hint.confidence, "heuristic");
  assert.ok(hint.yRange);
  assert.equal(hint.yRange?.best, -59);
  assert.ok(hint.candidates.length > 0);
  assert.ok(hint.candidates.every((c) => c.y === hint.yRange!.best));
  assert.match(hint.strategy, /branch-mine|verify|heuristic/i);
});

test("getResourceHint aliases map to a known band", async () => {
  const oracle = new MockWorldOracle();
  const hint = await oracle.getResourceHint("diamonds", ORIGIN);
  assert.ok(hint?.yRange);
  assert.equal(hint.resource, "diamond");
});

test("getResourceHint falls back to a surface strategy for non-ore", async () => {
  const oracle = new MockWorldOracle();
  const hint = await oracle.getResourceHint("sand", ORIGIN);
  assert.ok(hint);
  assert.equal(hint.yRange, undefined);
  assert.match(hint.strategy, /explore|surface/i);
});

test("getBiomeAt is deterministic per coarse cell and returns a known biome", async () => {
  const oracle = new MockWorldOracle();
  const here = await oracle.getBiomeAt({ x: 10, y: 64, z: 10 });
  const nearby = await oracle.getBiomeAt({ x: 20, y: 70, z: 20 }); // same 64-cell
  assert.equal(here, nearby);
  assert.equal(typeof here, "string");
  assert.ok(here.length > 0);
});
