/**
 * Wiring helpers that build a {@link ProtectionService} from the loaded config,
 * the region file, and per-run options. Centralizes the two-key override logic
 * so the CLI and the runner construct protection consistently.
 */

import type { Config } from "../config/index.js";
import { loadRegionConfig, type RegionConfig } from "./regions.js";
import {
  ProtectionService,
  type ProtectionEvent,
} from "./protectionService.js";

export interface ProtectionRunOptions {
  /**
   * The explicit per-run request to disable protection. This is only one of
   * the two keys — it has no effect unless ALLOW_DESTRUCTIVE_PROTECTED_ACTIONS
   * is also set in config.
   */
  disableProtection?: boolean;
  /** Optional sink for denied/bypassed events (e.g. per-run JSONL writer). */
  recordEvent?: (event: ProtectionEvent) => void;
  /** Pre-loaded region config (avoids a second disk read in tests). */
  regionConfig?: RegionConfig;
}

/** Construct a ProtectionService for a run from config + region file. */
export function createProtectionService(
  config: Config,
  options: ProtectionRunOptions = {},
): ProtectionService {
  const regionConfig = options.regionConfig ?? loadRegionConfig();
  const opts: ConstructorParameters<typeof ProtectionService>[0] = {
    regions: regionConfig.regions,
    worldProtectionEnabled: config.safety.worldProtection,
    overrideConfigAllowed: config.safety.allowDestructiveProtectedActions,
    overrideRunRequested: options.disableProtection ?? false,
  };
  if (regionConfig.protectedBlockTypes) {
    opts.protectedBlockTypes = regionConfig.protectedBlockTypes;
  }
  if (options.recordEvent) opts.recordEvent = options.recordEvent;
  return new ProtectionService(opts);
}
