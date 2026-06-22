import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  appendJsonl,
  encodeJsonlLine,
  parseJsonl,
  readJsonl,
} from "../src/storage/jsonl.js";

function tmpFile(): { dir: string; file: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "cimc-jsonl-"));
  return { dir, file: path.join(dir, "nested", "log.jsonl") };
}

test("encodeJsonlLine produces one newline-terminated line", () => {
  const line = encodeJsonlLine({ a: 1 });
  assert.equal(line, '{"a":1}\n');
  assert.equal(line.split("\n").length, 2);
});

test("appendJsonl creates parent dirs and round-trips records", () => {
  const { dir, file } = tmpFile();
  try {
    appendJsonl(file, { n: 1, msg: "one" });
    appendJsonl(file, { n: 2, msg: "two" });
    const rows = readJsonl<{ n: number; msg: string }>(file);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], { n: 1, msg: "one" });
    assert.deepEqual(rows[1], { n: 2, msg: "two" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readJsonl returns [] for a missing file", () => {
  assert.deepEqual(readJsonl("/no/such/file.jsonl"), []);
});

test("parseJsonl skips blank lines", () => {
  assert.deepEqual(parseJsonl('{"a":1}\n\n  \n{"b":2}\n'), [
    { a: 1 },
    { b: 2 },
  ]);
});

test("parseJsonl reports the offending line number", () => {
  assert.throws(
    () => parseJsonl('{"a":1}\n{bad}\n'),
    /Malformed JSONL at line 2/,
  );
});
