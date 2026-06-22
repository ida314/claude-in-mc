/**
 * Append-only JSONL (newline-delimited JSON) storage.
 *
 * JSONL is the framework's durable, streamable record format for run event
 * logs and the skill-execution ledger: one self-contained JSON object per
 * line, cheap to append, tail, and replay.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";

function ensureParentDir(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

/** Serialize a single record to one JSONL line (no embedded newlines). */
export function encodeJsonlLine(record: unknown): string {
  return JSON.stringify(record) + "\n";
}

/** Append one record as a line. Creates the file and parents if needed. */
export function appendJsonl(filePath: string, record: unknown): void {
  ensureParentDir(filePath);
  appendFileSync(filePath, encodeJsonlLine(record), "utf8");
}

/** Async variant of {@link appendJsonl}. */
export async function appendJsonlAsync(
  filePath: string,
  record: unknown,
): Promise<void> {
  ensureParentDir(filePath);
  await appendFile(filePath, encodeJsonlLine(record), "utf8");
}

/**
 * Parse JSONL text into records. Blank lines are skipped. A malformed line
 * throws with its 1-based line number so corrupt logs are easy to locate.
 */
export function parseJsonl<T = unknown>(text: string): T[] {
  const out: T[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch (err) {
      throw new Error(
        `Malformed JSONL at line ${i + 1}: ${(err as Error).message}`,
      );
    }
  }
  return out;
}

/** Read and parse a whole JSONL file. Returns [] if the file is absent. */
export function readJsonl<T = unknown>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  return parseJsonl<T>(readFileSync(filePath, "utf8"));
}

/** Async variant of {@link readJsonl}. */
export async function readJsonlAsync<T = unknown>(
  filePath: string,
): Promise<T[]> {
  if (!existsSync(filePath)) return [];
  return parseJsonl<T>(await readFile(filePath, "utf8"));
}
