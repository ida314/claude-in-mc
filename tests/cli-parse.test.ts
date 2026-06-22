import { test } from "node:test";
import assert from "node:assert/strict";

import { parseArgs, isParseError } from "../src/cli/parse.js";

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

test("unknown command is a parse error", () => {
  assert.ok(isParseError(parseArgs(["frobnicate"])));
});
