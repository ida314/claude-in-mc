/**
 * Minimal leveled logger.
 *
 * Logs go to the console (human-readable, stderr for warn/error) and can be
 * mirrored to a JSONL sink for durable, machine-readable run logs. Secrets are
 * never logged here; callers must pass already-redacted context.
 */

import { appendJsonl } from "../storage/jsonl.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  scope: string;
  message: string;
  context?: Record<string, unknown>;
}

export interface LoggerOptions {
  /** Minimum level to emit. */
  level?: LogLevel;
  /** Logical component name, prefixed to console output. */
  scope?: string;
  /** Optional JSONL file path to mirror structured entries to. */
  sink?: string;
  /** Whether to write to the console. Defaults to true. */
  console?: boolean;
}

export class Logger {
  private readonly level: LogLevel;
  private readonly scope: string;
  private readonly sink: string | undefined;
  private readonly toConsole: boolean;

  constructor(opts: LoggerOptions = {}) {
    this.level = opts.level ?? "info";
    this.scope = opts.scope ?? "app";
    this.sink = opts.sink;
    this.toConsole = opts.console ?? true;
  }

  /** Derive a child logger sharing sink/level but with a narrower scope. */
  child(scope: string): Logger {
    const opts: LoggerOptions = {
      level: this.level,
      scope: `${this.scope}:${scope}`,
      console: this.toConsole,
    };
    if (this.sink !== undefined) opts.sink = this.sink;
    return new Logger(opts);
  }

  private enabled(level: LogLevel): boolean {
    return LEVEL_ORDER[level] >= LEVEL_ORDER[this.level];
  }

  private emit(
    level: LogLevel,
    message: string,
    context?: Record<string, unknown>,
  ): void {
    if (!this.enabled(level)) return;

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      scope: this.scope,
      message,
      ...(context ? { context } : {}),
    };

    if (this.toConsole) {
      const prefix = `${entry.timestamp} ${level.toUpperCase().padEnd(5)} [${this.scope}]`;
      const line = context
        ? `${prefix} ${message} ${JSON.stringify(context)}`
        : `${prefix} ${message}`;
      // warn/error to stderr so structured stdout stays clean.
      if (level === "warn" || level === "error") console.error(line);
      else console.log(line);
    }

    if (this.sink) {
      try {
        appendJsonl(this.sink, entry);
      } catch {
        // A failing log sink must never crash the agent.
      }
    }
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.emit("debug", message, context);
  }
  info(message: string, context?: Record<string, unknown>): void {
    this.emit("info", message, context);
  }
  warn(message: string, context?: Record<string, unknown>): void {
    this.emit("warn", message, context);
  }
  error(message: string, context?: Record<string, unknown>): void {
    this.emit("error", message, context);
  }
}

/** Convenience factory. */
export function createLogger(opts: LoggerOptions = {}): Logger {
  return new Logger(opts);
}
