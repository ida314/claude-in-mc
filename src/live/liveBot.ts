/**
 * Live bot lifecycle manager.
 *
 * Owns the connect → spawn → ready → disconnect lifecycle and the (optional,
 * conservative) reconnect behavior, and builds {@link LiveSkillContext}s bound
 * to a run's ProtectionService and observation sink. It is deliberately
 * decoupled from Mineflayer via the injectable {@link BotSessionFactory}: the
 * default factory is the real {@link createMineflayerSession}, while tests pass
 * a fake factory backed by a fake adapter (no server, no Mineflayer).
 *
 * Live execution is OFF unless ENABLE_LIVE_EXECUTION=true. {@link assertLiveExecutionEnabled}
 * is the single chokepoint that enforces this for any entrypoint that would act
 * in the world.
 */

import type { Config } from "../config/index.js";
import type { Logger } from "../logger/index.js";
import { ProtectionService } from "../safety/protectionService.js";
import type { StructuredObservation } from "../skills/observations.js";
import {
  connectionOptionsFromConfig,
  type BotAdapter,
  type BotConnectionOptions,
} from "./botTypes.js";
import {
  createMineflayerSession,
  type BotSession,
  type BotSessionFactory,
} from "./mineflayerAdapter.js";
import { LiveSkillContext, type LiveContextOptions } from "./liveContext.js";

/**
 * Refuse to act in a live world unless explicitly enabled. Every live
 * entrypoint calls this first, so the dry-run-by-default posture cannot be
 * bypassed by accident.
 */
export function assertLiveExecutionEnabled(config: Config): void {
  if (!config.features.liveExecution) {
    throw new Error(
      "Live execution is disabled. Set ENABLE_LIVE_EXECUTION=true to connect a real bot " +
        "(use a disposable test world). Refusing to connect.",
    );
  }
}

export interface LiveBotOptions {
  logger: Logger;
  /** Injectable session factory (defaults to the real Mineflayer session). */
  sessionFactory?: BotSessionFactory;
  /** Max automatic reconnect attempts after an unexpected close. Default 0 (off). */
  reconnectAttempts?: number;
  /** Delay between reconnect attempts, ms. Default 5000. */
  reconnectDelayMs?: number;
}

export class LiveBot {
  readonly options: BotConnectionOptions;
  private readonly logger: Logger;
  private readonly sessionFactory: BotSessionFactory;
  private readonly reconnectAttempts: number;
  private readonly reconnectDelayMs: number;

  private session: BotSession | null = null;
  private reconnectsUsed = 0;
  private intentionalQuit = false;

  constructor(
    private readonly config: Config,
    opts: LiveBotOptions,
  ) {
    this.options = connectionOptionsFromConfig(config);
    this.logger = opts.logger;
    this.sessionFactory = opts.sessionFactory ?? createMineflayerSession;
    this.reconnectAttempts = opts.reconnectAttempts ?? 0;
    this.reconnectDelayMs = opts.reconnectDelayMs ?? 5000;
  }

  /** The connected adapter. Throws if {@link connect} has not completed. */
  get adapter(): BotAdapter {
    if (!this.session) throw new Error("LiveBot is not connected; call connect() first.");
    return this.session.adapter;
  }

  get connected(): boolean {
    return this.session !== null;
  }

  /**
   * Connect and wait for spawn. Enforces the live-execution gate, logs the
   * connection target (never secrets), and wires conservative reconnect.
   */
  async connect(): Promise<BotAdapter> {
    assertLiveExecutionEnabled(this.config);
    this.intentionalQuit = false;
    this.logger.info(
      `Connecting to ${this.options.host}:${this.options.port} as ${this.options.username} (auth=${this.options.auth})…`,
    );
    const session = await this.sessionFactory(this.options, this.logger);
    this.session = session;
    session.onClose((reason) => this.handleClose(reason));
    this.logger.info("Bot ready.");
    return session.adapter;
  }

  /** Build a live Safe-API context bound to this bot. */
  makeContext(
    protection: ProtectionService,
    extra: Omit<LiveContextOptions, "adapter" | "protection"> & {
      observationSink?: (obs: StructuredObservation) => void;
    } = {},
  ): LiveSkillContext {
    return new LiveSkillContext({ adapter: this.adapter, protection, ...extra });
  }

  /** Intentional disconnect; suppresses reconnect. */
  disconnect(reason = "agent shutdown"): void {
    this.intentionalQuit = true;
    this.session?.quit(reason);
    this.session = null;
  }

  private handleClose(reason: string): void {
    this.session = null;
    if (this.intentionalQuit) return;
    this.logger.warn(`Connection closed (${reason}).`);
    if (this.reconnectsUsed >= this.reconnectAttempts) {
      if (this.reconnectAttempts > 0) this.logger.error("Exhausted reconnect attempts.");
      return;
    }
    this.reconnectsUsed++;
    const attempt = this.reconnectsUsed;
    this.logger.info(
      `Reconnecting (attempt ${attempt}/${this.reconnectAttempts}) in ${this.reconnectDelayMs}ms…`,
    );
    setTimeout(() => {
      this.connect().catch((err) => {
        this.logger.error(`Reconnect attempt ${attempt} failed: ${(err as Error).message}`);
      });
    }, this.reconnectDelayMs);
  }
}
