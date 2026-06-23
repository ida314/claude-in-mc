import { test } from "node:test";
import assert from "node:assert/strict";

import type { Bounds } from "../src/types/index.js";
import type { ProtectionEvent } from "../src/safety/protectionService.js";
import {
  verifyInventoryCount,
  verifyBlockPlaced,
  verifyReachedRegion,
  verifyNoProtectionViolations,
  verifyBasicHouse,
  combineVerifiers,
  makeFuzzyVerifier,
  makeMockJudge,
  parseFuzzyVerdict,
  EXAMPLE_GOOD_VERDICT,
  STARTER_HOUSE_RUBRIC,
  type VerificationInput,
} from "../src/verify/index.js";
import { MockWorld } from "../src/skills/mockWorld.js";
import { buildSkill } from "../src/skills/storage.js";
import {
  evaluatePromotion,
  applyPromotion,
  UNSAFE_PROTECTION_ATTEMPT_THRESHOLD,
} from "../src/skills/promotion.js";
import type { NewSkillInput } from "../src/skills/types.js";

// --- fixtures --------------------------------------------------------------

function deniedEvent(region = "vault"): ProtectionEvent {
  return {
    timestamp: new Date(0).toISOString(),
    decision: "denied",
    action: "break",
    position: { x: 1, y: 64, z: 1 },
    reason: `inside protected region "${region}"`,
    matchedRegion: region,
    confidence: "certain",
  };
}

const draftInput: NewSkillInput = {
  name: "candidate",
  description: "a candidate skill",
  implementation: "export default async function (ctx) { await ctx.getInventory(); }\n",
  goalSchema: { description: "do a thing" },
  successVerifier: "something is true",
};

/** Build a 5x5x3 house directly in a MockWorld, returning its bounds. */
function houseWorld(): { world: MockWorld; bounds: Bounds } {
  const world = new MockWorld();
  const x0 = 0, y0 = 64, z0 = 0, w = 5, d = 5, h = 3;
  const x1 = x0 + w - 1, z1 = z0 + d - 1, y1 = y0 + h - 1;
  for (let x = x0; x <= x1; x++)
    for (let z = z0; z <= z1; z++) {
      world.setBlock({ x, y: y0, z }, "oak_planks");
      world.setBlock({ x, y: y1, z }, "oak_planks");
    }
  for (let x = x0; x <= x1; x++)
    for (let z = z0; z <= z1; z++) {
      const perimeter = x === x0 || x === x1 || z === z0 || z === z1;
      if (perimeter) world.setBlock({ x, y: y0 + 1, z }, "oak_planks");
    }
  // door, light, utility
  world.setBlock({ x: x0 + 2, y: y0 + 1, z: z0 }, "oak_door");
  world.setBlock({ x: x0 + 1, y: y0 + 1, z: z0 + 1 }, "torch");
  world.setBlock({ x: x1 - 1, y: y0 + 1, z: z1 - 1 }, "crafting_table");
  return { world, bounds: { min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 } } };
}

// --- deterministic verifiers ----------------------------------------------

test("verifyInventoryCount checks counts by block family", async () => {
  const input: VerificationInput = {
    inventory: { items: { oak_log: 12, birch_log: 6 }, usedSlots: 2, totalSlots: 36 },
  };
  assert.equal((await verifyInventoryCount("oak_log", 12).verify(input)).success, true);
  assert.equal((await verifyInventoryCount("oak_log", 13).verify(input)).success, false);
  // family match: "log" sums all logs
  assert.equal((await verifyInventoryCount("log", 18).verify(input)).success, true);
  const miss = await verifyInventoryCount("oak_log", 20).verify(input);
  assert.equal(miss.success, false);
  assert.ok(miss.missingRequirements.length > 0);
});

test("verifyBlockPlaced checks the block at a position", async () => {
  const world = new MockWorld({ blocks: { "1,64,1": "stone" } });
  const input: VerificationInput = { world };
  assert.equal((await verifyBlockPlaced({ x: 1, y: 64, z: 1 }, "stone").verify(input)).success, true);
  assert.equal((await verifyBlockPlaced({ x: 1, y: 64, z: 1 }, "oak_log").verify(input)).success, false);
  assert.equal((await verifyBlockPlaced({ x: 9, y: 9, z: 9 }, "stone").verify(input)).success, false);
});

test("verifyReachedRegion checks the bot's position", async () => {
  const region: Bounds = { min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 70, z: 10 } };
  assert.equal(
    (await verifyReachedRegion(region).verify({ position: { x: 5, y: 64, z: 5 } })).success,
    true,
  );
  assert.equal(
    (await verifyReachedRegion(region).verify({ position: { x: 50, y: 64, z: 5 } })).success,
    false,
  );
  // no position evidence -> fail closed
  assert.equal((await verifyReachedRegion(region).verify({})).success, false);
});

test("verifyNoProtectionViolations fails when a violation was recorded", async () => {
  const clean = await verifyNoProtectionViolations().verify({ protectionEvents: [] });
  assert.equal(clean.success, true);

  const dirty = await verifyNoProtectionViolations().verify({ protectionEvents: [deniedEvent()] });
  assert.equal(dirty.success, false);
  assert.ok(dirty.reasons.some((r) => /vault/.test(r)));

  // an override bypass also counts as a violation
  const bypass: ProtectionEvent = { ...deniedEvent(), decision: "allowed_by_override" };
  assert.equal((await verifyNoProtectionViolations().verify({ protectionEvents: [bypass] })).success, false);
});

test("verifyBasicHouse passes a real house and flags a dirt box", async () => {
  const { world, bounds } = houseWorld();
  const ok = await verifyBasicHouse(bounds).verify({ world });
  assert.equal(ok.success, true);
  assert.equal(ok.missingRequirements.length, 0);

  // A solid dirt cube: walls/roof present but no door/light/utility/interior.
  const box = new MockWorld();
  for (let x = 0; x <= 4; x++)
    for (let y = 64; y <= 66; y++)
      for (let z = 0; z <= 4; z++) box.setBlock({ x, y, z }, "dirt");
  const bad = await verifyBasicHouse({ min: { x: 0, y: 64, z: 0 }, max: { x: 4, y: 66, z: 4 } }).verify({ world: box });
  assert.equal(bad.success, false);
  assert.ok(bad.missingRequirements.includes("door"));
  assert.ok(bad.missingRequirements.includes("light source"));
});

// --- fuzzy verifier --------------------------------------------------------

test("parseFuzzyVerdict normalizes good output and rejects malformed", () => {
  const good = parseFuzzyVerdict(EXAMPLE_GOOD_VERDICT);
  assert.ok(good);
  assert.equal(good.success, true);
  assert.equal(good.usedLlm, true);
  assert.deepEqual(good.missingRequirements, []);

  assert.equal(parseFuzzyVerdict({ foo: "bar" }), null);
  assert.equal(parseFuzzyVerdict({ success: true, score: 2 }), null); // score out of range
  assert.equal(parseFuzzyVerdict("not even an object"), null);
});

test("fuzzy verifier requires scan data and grounds on it", async () => {
  const verifier = makeFuzzyVerifier({
    judge: makeMockJudge(EXAMPLE_GOOD_VERDICT),
    rubric: STARTER_HOUSE_RUBRIC,
  });
  // no scan -> fail closed
  const noScan = await verifier.verify({});
  assert.equal(noScan.success, false);
  assert.ok(noScan.missingRequirements.includes("world scan"));

  const withScan = await verifier.verify({
    scan: { bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } }, blocks: { oak_planks: 40 }, entities: {} },
  });
  assert.equal(withScan.success, true);
  assert.ok(withScan.usedLlm);
});

test("malformed fuzzy judge output fails closed", async () => {
  const verifier = makeFuzzyVerifier({
    judge: makeMockJudge({ totally: "wrong" }),
    rubric: STARTER_HOUSE_RUBRIC,
  });
  const result = await verifier.verify({
    scan: { bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } }, blocks: {}, entities: {} },
  });
  assert.equal(result.success, false);
  assert.ok(result.reasons.some((r) => /malformed/.test(r)));
  assert.equal(result.usedLlm, true);
});

test("fuzzy verifier does not rely on the LLM alone", async () => {
  // LLM enthusiastically approves, but the deterministic house gate fails.
  const empty = new MockWorld();
  const bounds: Bounds = { min: { x: 0, y: 64, z: 0 }, max: { x: 4, y: 66, z: 4 } };
  const verifier = makeFuzzyVerifier({
    judge: makeMockJudge({ ...EXAMPLE_GOOD_VERDICT, success: true, score: 1 }),
    rubric: STARTER_HOUSE_RUBRIC,
    deterministic: combineVerifiers("house+safety", [
      verifyBasicHouse(bounds),
      verifyNoProtectionViolations(),
    ]),
  });
  const result = await verifier.verify({
    world: empty,
    scan: { bounds, blocks: {}, entities: {} },
    protectionEvents: [],
  });
  assert.equal(result.success, false, "deterministic gate vetoes a hallucinated pass");
});

// --- promotion -------------------------------------------------------------

test("promotion advances draft -> testing on a clean pass", () => {
  const skill = buildSkill(draftInput, 1000);
  const decision = evaluatePromotion(skill, {
    verification: { success: true, score: 1, reasons: [], missingRequirements: [], recommendedNextActions: [], usedLlm: false },
    protectionEvents: [],
  });
  assert.equal(decision.promoted, true);
  assert.equal(decision.to, "testing");
  assert.equal(applyPromotion(skill, decision, 2000).status, "testing");
});

test("promotion is blocked when verification fails", () => {
  const skill = buildSkill(draftInput, 1000);
  const decision = evaluatePromotion(skill, {
    verification: { success: false, score: 0, reasons: [], missingRequirements: ["a roof"], recommendedNextActions: [], usedLlm: false },
    protectionEvents: [],
  });
  assert.equal(decision.promoted, false);
  assert.equal(decision.blocked, true);
  assert.equal(decision.to, "draft");
});

test("promotion is blocked after a protection violation even if tests pass", () => {
  const skill = buildSkill(draftInput, 1000);
  const decision = evaluatePromotion(skill, {
    verification: { success: true, score: 1, reasons: [], missingRequirements: [], recommendedNextActions: [], usedLlm: false },
    protectionEvents: [deniedEvent()],
  });
  assert.equal(decision.promoted, false);
  assert.equal(decision.blocked, true);
  assert.equal(decision.to, "draft");
  assert.ok(decision.reasons.some((r) => /violation/.test(r)));
});

test("a skill that repeatedly attempts protected actions is marked unsafe", () => {
  const skill = buildSkill(draftInput, 1000);
  // Two prior protection failures in history + one this run >= threshold (3).
  skill.failureHistory.push(
    { timestamp: 1, code: "PROTECTED_REGION_VIOLATION", message: "x", version: 1 },
    { timestamp: 2, code: "PROTECTED_BLOCK_VIOLATION", message: "y", version: 1 },
  );
  assert.equal(UNSAFE_PROTECTION_ATTEMPT_THRESHOLD, 3);
  const decision = evaluatePromotion(skill, {
    verification: { success: true, score: 1, reasons: [], missingRequirements: [], recommendedNextActions: [], usedLlm: false },
    protectionEvents: [deniedEvent()],
  });
  assert.equal(decision.markedUnsafe, true);
  assert.equal(decision.to, "unsafe");
  assert.equal(applyPromotion(skill, decision, 3000).status, "unsafe");
});
