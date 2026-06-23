/**
 * Public surface of the skills subsystem: the Safe Skill API, the mock context
 * for tests/dry-runs, versioned skill storage, observation logging, error
 * normalization, and the static unsafe-code screen.
 */

export type {
  SkillContext,
  SkillEntry,
  Blueprint,
  BlueprintBlock,
  BuildResult,
  ClearResult,
  GatherResult,
  ScanResult,
  SkippedBlock,
  WaitCondition,
} from "./context.js";

export { MockSkillContext, type MockContextOptions } from "./mockContext.js";
export { MockWorld, type MockWorldOptions } from "./mockWorld.js";

export {
  SkillStorage,
  buildSkill,
  slugify,
} from "./storage.js";
export type {
  SkillArtifact,
  SkillArtifactMeta,
  SkillExample,
  SkillFailure,
  SkillGoalSchema,
  SkillEmbedding,
  SkillLifecycleStatus,
  NewSkillInput,
} from "./types.js";
export {
  SkillArtifactSchema,
  SkillArtifactMetaSchema,
} from "./schema.js";

export {
  appendObservation,
  runObservationSink,
  observationsPath,
  type StructuredObservation,
} from "./observations.js";

export {
  normalizeError,
  repairHintFor,
  ActionError,
  ProtectionViolationError,
  NORMALIZED_ERROR_CODES,
  type NormalizedError,
  type NormalizedErrorCode,
} from "./errors.js";

export {
  scanForUnsafeCode,
  UNSAFE_PATTERNS,
  type UnsafeScanResult,
} from "./sandbox.js";

export {
  evaluatePromotion,
  applyPromotion,
  countViolations,
  countProtectionFailures,
  UNSAFE_PROTECTION_ATTEMPT_THRESHOLD,
  type PromotionEvidence,
  type PromotionDecision,
} from "./promotion.js";

export {
  BUILTIN_SKILLS,
  BUILTIN_SELF_TESTS,
  BUILTIN_IMPL_BY_ID,
  builtinById,
  builtinImpl,
  runSelfTest,
  type SelfTest,
  type SelfTestResult,
} from "./builtins/index.js";

export {
  selectSkills,
  selectBestSkill,
  tokenize,
  type SkillCandidate,
  type SelectOptions,
} from "./selector.js";

export {
  cosineSimilarity,
  NullEmbeddingProvider,
  type EmbeddingProvider,
} from "./embeddings.js";
