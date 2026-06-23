/**
 * Public surface of the verification subsystem: the uniform {@link Verifier}
 * interface, deterministic verifiers, and the fail-closed fuzzy verifier.
 */

export type {
  Verifier,
  VerifierKind,
  VerifierResult,
  VerificationInput,
} from "./types.js";
export { makeResult, boundsContains } from "./types.js";

export {
  verifyInventoryCount,
  verifyBlockPlaced,
  verifyReachedRegion,
  verifyNoProtectionViolations,
  verifyBasicHouse,
  verifyBlueprint,
  combineVerifiers,
  type BasicHouseOptions,
} from "./deterministic.js";

export {
  makeFuzzyVerifier,
  parseFuzzyVerdict,
  makeMockJudge,
  FuzzyVerdictSchema,
  EXAMPLE_GOOD_VERDICT,
  STARTER_HOUSE_RUBRIC,
  type FuzzyJudge,
  type FuzzyJudgeInput,
  type FuzzyVerdict,
  type FuzzyVerifierOptions,
} from "./fuzzy.js";
