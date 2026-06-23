import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parseArgs,
  isParseError,
  parseFlags,
  parseTriple,
} from "../src/cli/parse.js";

test("empty argv yields help", () => {
  const cmd = parseArgs([]);
  assert.ok(!isParseError(cmd) && cmd.name === "help");
});

test("goal captures multi-word text", () => {
  const cmd = parseArgs(["goal", "gather", "16", "oak", "logs"]);
  assert.ok(!isParseError(cmd) && cmd.name === "goal");
  if (!isParseError(cmd) && cmd.name === "goal") {
    assert.equal(cmd.text, "gather 16 oak logs");
  }
});

test("goal without text is a parse error", () => {
  assert.ok(isParseError(parseArgs(["goal"])));
});

test("runs:show requires an id", () => {
  assert.ok(isParseError(parseArgs(["runs:show"])));
  const ok = parseArgs(["runs:show", "run_123"]);
  assert.ok(!isParseError(ok) && ok.name === "runs:show");
  if (!isParseError(ok) && ok.name === "runs:show") {
    assert.equal(ok.runId, "run_123");
  }
});

test("skills:list parses", () => {
  const cmd = parseArgs(["skills:list"]);
  assert.ok(!isParseError(cmd) && cmd.name === "skills:list");
});

test("skills:show requires a skill id", () => {
  assert.ok(isParseError(parseArgs(["skills:show"])));
  const ok = parseArgs(["skills:show", "gather-oak-logs"]);
  assert.ok(!isParseError(ok) && ok.name === "skills:show");
  if (!isParseError(ok) && ok.name === "skills:show") {
    assert.equal(ok.skillId, "gather-oak-logs");
  }
});

test("skills:test requires a skill id", () => {
  assert.ok(isParseError(parseArgs(["skills:test"])));
  const ok = parseArgs(["skills:test", "gather_block"]);
  assert.ok(!isParseError(ok) && ok.name === "skills:test");
  if (!isParseError(ok) && ok.name === "skills:test") {
    assert.equal(ok.skillId, "gather_block");
  }
});

test("unknown command is a parse error", () => {
  assert.ok(isParseError(parseArgs(["frobnicate"])));
});

test("parseFlags handles --key value and --key=value", () => {
  assert.deepEqual(parseFlags(["--name", "main", "--min=-1,2,3", "--flag"]), {
    name: "main",
    min: "-1,2,3",
    flag: "true",
  });
});

test("parseTriple parses signed coords and rejects malformed", () => {
  assert.deepEqual(parseTriple("-100,-64,100"), { x: -100, y: -64, z: 100 });
  assert.equal(parseTriple("1,2"), undefined);
  assert.equal(parseTriple("a,b,c"), undefined);
});

test("protect:add parses name, dimension, and corners", () => {
  const cmd = parseArgs([
    "protect:add",
    "--name",
    "main_base",
    "--dimension",
    "overworld",
    "--min",
    "-100,-64,-100",
    "--max",
    "100,320,100",
    "--tags",
    "base,storage",
  ]);
  assert.ok(!isParseError(cmd) && cmd.name === "protect:add");
  if (!isParseError(cmd) && cmd.name === "protect:add") {
    assert.equal(cmd.region.name, "main_base");
    assert.deepEqual(cmd.region.min, { x: -100, y: -64, z: -100 });
    assert.deepEqual(cmd.region.tags, ["base", "storage"]);
  }
});

test("protect:add without --min is a parse error", () => {
  assert.ok(isParseError(parseArgs(["protect:add", "--name", "x", "--max", "1,1,1"])));
});

test("protect:check requires a --pos and accepts a dimension", () => {
  assert.ok(isParseError(parseArgs(["protect:check"])));
  const cmd = parseArgs(["protect:check", "--pos", "0,64,0", "--dimension", "nether"]);
  assert.ok(!isParseError(cmd) && cmd.name === "protect:check");
  if (!isParseError(cmd) && cmd.name === "protect:check") {
    assert.deepEqual(cmd.position, { x: 0, y: 64, z: 0 });
    assert.equal(cmd.dimension, "nether");
  }
});

test("protect:import defaults to merge and honors --replace", () => {
  const merge = parseArgs(["protect:import", "--file", "r.json"]);
  assert.ok(!isParseError(merge) && merge.name === "protect:import");
  if (!isParseError(merge) && merge.name === "protect:import") {
    assert.equal(merge.mode, "merge");
  }
  const replace = parseArgs(["protect:import", "--file", "r.json", "--replace"]);
  assert.ok(!isParseError(replace) && replace.name === "protect:import");
  if (!isParseError(replace) && replace.name === "protect:import") {
    assert.equal(replace.mode, "replace");
  }
});
