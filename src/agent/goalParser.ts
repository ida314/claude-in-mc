/**
 * Deterministic goal parsing.
 *
 * Classifies a natural-language request as `concrete` (machine-checkable, e.g.
 * "gather 16 oak logs") or `fuzzy` (needs LLM judgement, e.g. "build a small
 * starter house"), and extracts a structured target when the goal is concrete.
 * This is intentionally a deterministic heuristic — the LLM is only consulted
 * later for genuinely fuzzy goals, never to control the bot.
 */

import { makeId } from "./ids.js";
import type { SkillGoal } from "../types/index.js";

/** Verbs that, with a quantity + item, indicate a concrete gathering goal. */
const CONCRETE_VERBS = [
  "gather",
  "collect",
  "mine",
  "get",
  "craft",
  "smelt",
  "chop",
  "harvest",
  "kill",
  "obtain",
];

const NUMBER_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  ten: 10,
  sixteen: 16,
  thirty: 30,
  "thirty-two": 32,
  "sixty-four": 64,
};

/** Parse a quantity token (digits or a known number word). */
function parseQuantity(token: string | undefined): number | undefined {
  if (!token) return undefined;
  const n = Number(token);
  if (Number.isInteger(n) && n > 0) return n;
  return NUMBER_WORDS[token.toLowerCase()];
}

/**
 * Classify a goal and extract a structured target where possible.
 * Pure and deterministic; safe to unit-test.
 */
export function parseGoal(text: string, now: number = Date.now()): SkillGoal {
  const normalized = text.trim().replace(/\s+/g, " ");
  const lower = normalized.toLowerCase();
  const tokens = lower.split(" ");
  const verb = tokens[0] ?? "";

  // Pattern: <verb> <quantity> <item...>  e.g. "gather 16 oak logs"
  const quantity = parseQuantity(tokens[1]);
  const isConcreteVerb = CONCRETE_VERBS.includes(verb);

  if (isConcreteVerb && quantity !== undefined && tokens.length >= 3) {
    const item = tokens.slice(2).join("_").replace(/_+$/, "");
    return {
      id: makeId("goal"),
      text: normalized,
      kind: "concrete",
      target: { item, quantity },
      createdAt: now,
    };
  }

  // Otherwise treat as fuzzy (build/explore/decorate/etc.).
  return {
    id: makeId("goal"),
    text: normalized,
    kind: "fuzzy",
    createdAt: now,
  };
}
