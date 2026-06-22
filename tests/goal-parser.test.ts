import { test } from "node:test";
import assert from "node:assert/strict";

import { parseGoal } from "../src/agent/goalParser.js";

test("parses a concrete gather goal with quantity and item", () => {
  const g = parseGoal("gather 16 oak logs", 1000);
  assert.equal(g.kind, "concrete");
  assert.equal(g.target?.quantity, 16);
  assert.equal(g.target?.item, "oak_logs");
  assert.equal(g.createdAt, 1000);
});

test("handles number words", () => {
  const g = parseGoal("collect sixty-four cobblestone");
  assert.equal(g.kind, "concrete");
  assert.equal(g.target?.quantity, 64);
  assert.equal(g.target?.item, "cobblestone");
});

test("classifies a build request as fuzzy", () => {
  const g = parseGoal("build a small starter house");
  assert.equal(g.kind, "fuzzy");
  assert.equal(g.target, undefined);
});

test("a bare verb without quantity is fuzzy", () => {
  const g = parseGoal("mine");
  assert.equal(g.kind, "fuzzy");
});
