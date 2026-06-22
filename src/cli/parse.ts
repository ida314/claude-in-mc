/**
 * Tiny, dependency-free CLI argument parser for the agent shell.
 * Kept separate from command execution so it can be unit-tested in isolation.
 */

export type Command =
  | { name: "dev" }
  | { name: "goal"; text: string }
  | { name: "skills:list" }
  | { name: "runs:show"; runId: string }
  | { name: "help" };

export interface ParseError {
  error: string;
}

export function isParseError(x: Command | ParseError): x is ParseError {
  return (x as ParseError).error !== undefined;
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

    case "runs:show": {
      const runId = rest[0]?.trim();
      if (!runId) return { error: "runs:show requires a <run_id>" };
      return { name: "runs:show", runId };
    }

    default:
      return { error: `unknown command: ${name}` };
  }
}

export const HELP_TEXT = `claude-in-mc — local-first Minecraft agent framework

Usage:
  npm run dev                         Show config + safety status (health check)
  npm run goal -- "<goal text>"       Plan & dry-run a goal
  npm run skills:list                 List skills in the local library
  npm run runs:show <run_id>          Show a persisted run record

Examples:
  npm run goal -- "gather 16 oak logs"
  npm run goal -- "build a small starter house"
`;
