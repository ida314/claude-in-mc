/**
 * Tiny, dependency-free CLI argument parser for the agent shell.
 * Kept separate from command execution so it can be unit-tested in isolation.
 */

import type { Dimension, Position } from "../types/index.js";
import type { ProtectedRegion } from "../safety/regions.js";

export type Command =
  | { name: "dev" }
  | { name: "goal"; text: string }
  | { name: "skills:list" }
  | { name: "skills:show"; skillId: string }
  | { name: "skills:test"; skillId: string }
  | { name: "runs:show"; runId: string }
  | { name: "protect:add"; region: ProtectedRegion }
  | { name: "protect:list" }
  | { name: "protect:remove"; regionName: string }
  | { name: "protect:check"; position: Position; dimension: Dimension }
  | { name: "protect:import"; file: string; mode: "merge" | "replace" }
  | { name: "help" };

export interface ParseError {
  error: string;
}

export function isParseError(x: Command | ParseError): x is ParseError {
  return (x as ParseError).error !== undefined;
}

/** Parse `--key value` and `--key=value` flags into a record. */
export function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg || !arg.startsWith("--")) continue;
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
    } else {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[body] = next;
        i++;
      } else {
        flags[body] = "true";
      }
    }
  }
  return flags;
}

/** Parse "x,y,z" into a Position, or return undefined if malformed. */
export function parseTriple(value: string | undefined): Position | undefined {
  if (!value) return undefined;
  const parts = value.split(",").map((p) => Number(p.trim()));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return undefined;
  }
  return { x: parts[0]!, y: parts[1]!, z: parts[2]! };
}

function parseDimension(value: string | undefined): Dimension | undefined {
  if (value === undefined) return "overworld";
  if (value === "overworld" || value === "nether" || value === "end") {
    return value;
  }
  return undefined;
}

/**
 * Parse argv (excluding `node` and script path) into a Command.
 * Returns a ParseError describing the problem rather than throwing.
 */
export function parseArgs(argv: string[]): Command | ParseError {
  const [name, ...rest] = argv;

  if (!name || name === "help" || name === "--help" || name === "-h") {
    return { name: "help" };
  }

  switch (name) {
    case "dev":
      return { name: "dev" };

    case "goal": {
      const text = rest.join(" ").trim();
      if (!text) return { error: 'goal requires text, e.g. goal "gather 16 oak logs"' };
      return { name: "goal", text };
    }

    case "skills:list":
      return { name: "skills:list" };

    case "skills:show": {
      const skillId = rest[0]?.trim();
      if (!skillId) return { error: "skills:show requires a <skill_id>" };
      return { name: "skills:show", skillId };
    }

    case "skills:test": {
      const skillId = rest[0]?.trim();
      if (!skillId) return { error: "skills:test requires a <skill_id>" };
      return { name: "skills:test", skillId };
    }

    case "runs:show": {
      const runId = rest[0]?.trim();
      if (!runId) return { error: "runs:show requires a <run_id>" };
      return { name: "runs:show", runId };
    }

    case "protect:add": {
      const flags = parseFlags(rest);
      const regionName = flags.name?.trim();
      if (!regionName) return { error: "protect:add requires --name" };
      const min = parseTriple(flags.min);
      const max = parseTriple(flags.max);
      if (!min) return { error: 'protect:add requires --min "x,y,z"' };
      if (!max) return { error: 'protect:add requires --max "x,y,z"' };
      const dimension = parseDimension(flags.dimension);
      if (!dimension) {
        return { error: "invalid --dimension (overworld|nether|end)" };
      }
      const region: ProtectedRegion = { name: regionName, dimension, min, max };
      if (flags.tags) {
        region.tags = flags.tags.split(",").map((t) => t.trim()).filter(Boolean);
      }
      if (flags.notes) region.notes = flags.notes;
      return { name: "protect:add", region };
    }

    case "protect:list":
      return { name: "protect:list" };

    case "protect:remove": {
      const flags = parseFlags(rest);
      const regionName = (flags.name ?? rest[0])?.trim();
      if (!regionName) return { error: "protect:remove requires --name" };
      return { name: "protect:remove", regionName };
    }

    case "protect:check": {
      const flags = parseFlags(rest);
      const position = parseTriple(flags.pos);
      if (!position) return { error: 'protect:check requires --pos "x,y,z"' };
      const dimension = parseDimension(flags.dimension);
      if (!dimension) {
        return { error: "invalid --dimension (overworld|nether|end)" };
      }
      return { name: "protect:check", position, dimension };
    }

    case "protect:import": {
      const flags = parseFlags(rest);
      const file = (flags.file ?? rest[0])?.trim();
      if (!file) return { error: "protect:import requires --file <path>" };
      const mode = flags.replace === "true" || flags.mode === "replace" ? "replace" : "merge";
      return { name: "protect:import", file, mode };
    }

    default:
      return { error: `unknown command: ${name}` };
  }
}

export const HELP_TEXT = `claude-in-mc — local-first Minecraft agent framework

Usage:
  npm run dev                         Show config + safety status (health check)
  npm run goal -- "<goal text>"       Plan & dry-run a goal
  npm run skills:list                 List skills in the local library (status/version)
  npm run skills:show <skill_id>      Show a skill artifact, verifier + failure history
  npm run skills:test <skill_id>      Run a skill's verifier/self-test + promotion check
  npm run runs:show <run_id>          Show a persisted run record

Protection (anti-griefing):
  npm run protect:add -- --name main_base --dimension overworld \\
                         --min "-100,-64,-100" --max "100,320,100"
  npm run protect:list                List protected regions
  npm run protect:remove -- --name main_base
  npm run protect:check -- --pos "0,64,0" --dimension overworld
  npm run protect:import -- --file ./regions.json [--replace]

Examples:
  npm run goal -- "gather 16 oak logs"
  npm run goal -- "build a small starter house"
`;
