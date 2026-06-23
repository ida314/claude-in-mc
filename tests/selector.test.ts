import { test } from "node:test";
import assert from "node:assert/strict";

import { buildSkill } from "../src/skills/storage.js";
import {
  selectSkills,
  selectBestSkill,
  NullEmbeddingProvider,
  cosineSimilarity,
} from "../src/skills/index.js";
import type { SkillArtifact, NewSkillInput } from "../src/skills/types.js";

function skill(input: Partial<NewSkillInput> & { name: string; status?: NewSkillInput["status"] }): SkillArtifact {
  return buildSkill(
    {
      name: input.name,
      description: input.description ?? "",
      implementation: "export default async function (ctx) { await ctx.getInventory(); }\n",
      goalSchema: input.goalSchema ?? { description: "" },
      successVerifier: "x",
      tags: input.tags ?? [],
      examples: input.examples ?? [],
      status: input.status ?? "approved",
      ...(input.id ? { id: input.id } : {}),
    },
    1000,
  );
}

const LIBRARY: SkillArtifact[] = [
  skill({
    id: "gather_block",
    name: "gather_block",
    description: "Harvest wood logs and other blocks",
    tags: ["gather", "wood"],
    goalSchema: { description: "Gather count of blockName", parameters: { blockName: "string", count: "number" } },
    examples: [{ goal: "gather 16 oak logs" }],
  }),
  skill({
    id: "build_house",
    name: "build_house",
    description: "Construct a shelter with walls and a roof",
    tags: ["build", "shelter"],
    goalSchema: { description: "Build a house" },
  }),
  skill({
    id: "draft_miner",
    name: "draft_miner",
    description: "Mine deep tunnels for ores",
    tags: ["mine"],
    status: "draft",
  }),
];

test("skill selection: exact name match wins", async () => {
  const ranked = await selectSkills(LIBRARY, { query: "gather_block" });
  assert.equal(ranked[0]?.skill.id, "gather_block");
  assert.ok(ranked[0]?.matchedBy.includes("exact"));
});

test("skill selection: preferred skill hint is selected", async () => {
  const best = await selectBestSkill(LIBRARY, { query: "make a dwelling", preferredSkill: "build_house" });
  assert.equal(best?.skill.id, "build_house");
  assert.ok(best?.matchedBy.includes("preferred"));
});

test("skill selection: keyword match over description/tags/examples", async () => {
  const best = await selectBestSkill(LIBRARY, { query: "construct a shelter with a roof" });
  assert.equal(best?.skill.id, "build_house");
  assert.ok(best?.matchedBy.includes("keyword"));

  const wood = await selectBestSkill(LIBRARY, { query: "chop oak logs for wood", type: "gather" });
  assert.equal(wood?.skill.id, "gather_block");
});

test("skill selection: type matches a tag", async () => {
  const ranked = await selectSkills(LIBRARY, { query: "do something", type: "build" });
  assert.equal(ranked[0]?.skill.id, "build_house");
  assert.ok(ranked[0]?.matchedBy.includes("tag"));
});

test("skill selection: excludes non-approved skills by default", async () => {
  // The draft miner is the only plausible match for "mine ores", yet excluded.
  const ranked = await selectSkills(LIBRARY, { query: "mine ores tunnels" });
  assert.ok(!ranked.some((c) => c.skill.id === "draft_miner"));
  // ...but available when the approval requirement is lifted.
  const withDrafts = await selectSkills(LIBRARY, { query: "mine ores tunnels", requireApproved: false });
  assert.ok(withDrafts.some((c) => c.skill.id === "draft_miner"));
});

test("skill selection: returns nothing when no skill is adequate", async () => {
  const best = await selectBestSkill(LIBRARY, { query: "negotiate a trade with villagers" });
  assert.equal(best, null);
});

test("optional embedding provider is accepted and never blocks selection", async () => {
  const best = await selectBestSkill(LIBRARY, {
    query: "gather_block",
    embeddingProvider: new NullEmbeddingProvider(),
  });
  assert.equal(best?.skill.id, "gather_block");
});

test("cosineSimilarity behaves sanely", () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([], [1]), 0);
});
