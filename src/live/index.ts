/**
 * Public surface of the live Minecraft backend: the typed bot adapter boundary,
 * the safe pathfinder profile, the live Safe-API context, the lifecycle manager,
 * and the live skill runner. Mineflayer itself is only imported lazily inside
 * {@link import("./mineflayerAdapter.js")}.
 */

export {
  connectionOptionsFromConfig,
  toInventorySummary,
  type BotAdapter,
  type AdapterBlock,
  type AdapterItem,
  type BotConnectionOptions,
} from "./botTypes.js";

export {
  configureSafeMovements,
  SAFE_MOVEMENT_FLAGS,
  type SafeMovementsShape,
} from "./movements.js";

export { LiveSkillContext, type LiveContextOptions } from "./liveContext.js";

export {
  createMineflayerSession,
  MineflayerAdapter,
  type BotSession,
  type BotSessionFactory,
} from "./mineflayerAdapter.js";

export {
  LiveBot,
  assertLiveExecutionEnabled,
  type LiveBotOptions,
} from "./liveBot.js";

export { LiveSkillRunner } from "./liveRunner.js";

export {
  createExecutionBackend,
  assertBaritoneTaskSafe,
  MineflayerBackend,
  BaritoneBackend,
  type ExecutionBackend,
  type ExecutionBackendDeps,
  type BaritoneBackendOptions,
} from "./baritone.js";
