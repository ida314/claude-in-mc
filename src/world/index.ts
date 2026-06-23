/**
 * World/seed intelligence: the {@link WorldOracle} extension point and its
 * deterministic mock provider. Answers are HINTS to verify in-world, never
 * ground truth — see {@link import("./oracle.js")} for the contract.
 */

export type {
  WorldOracle,
  BiomeHint,
  StructureHint,
  ResourceHint,
  SeedInfo,
  HintConfidence,
} from "./oracle.js";

export { MockWorldOracle, type MockWorldOracleOptions } from "./mockOracle.js";
