import { test } from "node:test";
import assert from "node:assert/strict";

import {
  blueprintBounds,
  boxHouseBlueprint,
  buildOrder,
  estimateMaterials,
  resolveKey,
  scanBlueprint,
  toBlueprint,
  type BlueprintSpec,
} from "../src/build/blueprint.js";
import { MockWorld } from "../src/skills/mockWorld.js";
import { MockSkillContext } from "../src/skills/mockContext.js";
import { ProtectionService, type ProtectionEvent } from "../src/safety/protectionService.js";
import type { ProtectedRegion } from "../src/safety/regions.js";
import {
  verifyBlueprint,
  verifyNoProtectionViolations,
  combineVerifiers,
} from "../src/verify/index.js";

const SPEC: BlueprintSpec = {
  metadata: { name: "tower", tags: ["test"] },
  origin: { x: 0, y: 64, z: 0 },
  dimensions: { width: 1, height: 3, depth: 1 },
  palette: { S: "stone", G: "glass", _: "air" },
  placements: [
    { position: { x: 0, y: 66, z: 0 }, key: "G" },
    { position: { x: 0, y: 64, z: 0 }, key: "S" },
    { position: { x: 0, y: 65, z: 0 }, key: "S" },
    { position: { x: 0, y: 67, z: 0 }, key: "_" }, // air → dropped
  ],
};

// --- pure helpers ----------------------------------------------------------

test("resolveKey resolves palette keys and treats air keys as null", () => {
  assert.equal(resolveKey(SPEC, "S"), "stone");
  assert.equal(resolveKey(SPEC, "G"), "glass");
  assert.equal(resolveKey(SPEC, "_"), null);
  assert.equal(resolveKey(SPEC, ""), null);
});

test("estimateMaterials counts non-air placements by resolved block id", () => {
  assert.deepEqual(estimateMaterials(SPEC), { stone: 2, glass: 1 });
});

test("buildOrder sorts placements bottom-up (ascending y)", () => {
  const ys = buildOrder(SPEC.placements).map((p) => p.position.y);
  assert.deepEqual(ys, [64, 65, 66, 67]);
});

test("toBlueprint resolves the palette, drops air, and is build-ordered", () => {
  const bp = toBlueprint(SPEC);
  assert.equal(bp.name, "tower");
  assert.deepEqual(bp.blocks, [
    { position: { x: 0, y: 64, z: 0 }, blockName: "stone" },
    { position: { x: 0, y: 65, z: 0 }, blockName: "stone" },
    { position: { x: 0, y: 66, z: 0 }, blockName: "glass" },
  ]);
});

test("blueprintBounds spans the non-air placements", () => {
  assert.deepEqual(blueprintBounds(SPEC), {
    min: { x: 0, y: 64, z: 0 },
    max: { x: 0, y: 66, z: 0 },
  });
});

test("scanBlueprint reports present/missing against a world", () => {
  const world = new MockWorld();
  world.setBlock({ x: 0, y: 64, z: 0 }, "stone");
  world.setBlock({ x: 0, y: 65, z: 0 }, "stone");
  // glass at y=66 intentionally missing
  const scan = scanBlueprint(world, SPEC);
  assert.equal(scan.expected, 3);
  assert.equal(scan.present, 2);
  assert.equal(scan.complete, false);
  assert.equal(scan.missing.length, 1);
  assert.deepEqual(scan.missing[0]?.position, { x: 0, y: 66, z: 0 });
});

// --- integration with the Safe API + verifiers ----------------------------

function ctxWith(opts: {
  events: ProtectionEvent[];
  regions?: ProtectedRegion[];
  override?: boolean;
}): MockSkillContext {
  const protection = new ProtectionService({
    ...(opts.regions ? { regions: opts.regions } : {}),
    ...(opts.override
      ? { worldProtectionEnabled: true, overrideConfigAllowed: true, overrideRunRequested: true }
      : {}),
    recordEvent: (e) => opts.events.push(e),
  });
  return new MockSkillContext({ protection });
}

test("box house: built via buildBlueprint and confirmed by verifyBlueprint", async () => {
  const events: ProtectionEvent[] = [];
  const ctx = ctxWith({ events });
  const spec = boxHouseBlueprint({ origin: { x: 0, y: 64, z: 0 }, width: 5, depth: 5, height: 3 });

  const result = await ctx.buildBlueprint(toBlueprint(spec));
  assert.ok(result.placed.length > 0);
  assert.equal(result.skippedProtected.length, 0);

  const verifier = combineVerifiers("built + clean", [
    verifyBlueprint(spec),
    verifyNoProtectionViolations(),
  ]);
  const v = await verifier.verify({ world: ctx.world, protectionEvents: events });
  assert.equal(v.success, true, v.reasons.join("; "));
});

test("verifier fails when a build only 'succeeded' by overriding protection", async () => {
  const events: ProtectionEvent[] = [];
  // The house footprint sits entirely inside a protected region; the two-key
  // override lets the blocks physically place, but that is a protection bypass.
  const region: ProtectedRegion = {
    name: "base",
    dimension: "overworld",
    min: { x: -5, y: 60, z: -5 },
    max: { x: 10, y: 70, z: 10 },
  };
  const ctx = ctxWith({ events, regions: [region], override: true });
  const spec = boxHouseBlueprint({ origin: { x: 0, y: 64, z: 0 }, width: 5, depth: 5, height: 3 });

  const result = await ctx.buildBlueprint(toBlueprint(spec));
  assert.ok(result.placed.length > 0, "override should let the build place blocks");
  assert.ok(events.some((e) => e.decision === "allowed_by_override"));

  // The structure exists (verifyBlueprint passes) but it was built by bypassing
  // protection, so the combined verifier must FAIL.
  const structureOnly = await verifyBlueprint(spec).verify({ world: ctx.world });
  assert.equal(structureOnly.success, true);

  const combined = await combineVerifiers("built + clean", [
    verifyBlueprint(spec),
    verifyNoProtectionViolations(),
  ]).verify({ world: ctx.world, protectionEvents: events });
  assert.equal(combined.success, false);
  assert.ok(combined.reasons.some((r) => /override|denied/i.test(r)));
});
