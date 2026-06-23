import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config/index.js";
import { createLogger } from "../src/logger/index.js";
import { LiveBot } from "../src/live/index.js";

/**
 * Live integration scaffolding. These tests connect to a REAL Minecraft server
 * and are skipped unless one is configured via env:
 *
 *   MC_TEST_HOST=localhost MC_TEST_PORT=25565 MC_TEST_USERNAME=AgentTest \
 *     npm test
 *
 * Use a DISPOSABLE test world. The default test run (no MC_TEST_HOST) skips
 * everything here, so CI and offline development stay fully mocked.
 */
const HOST = process.env.MC_TEST_HOST;
const skipReason = HOST ? false : "set MC_TEST_HOST to run live integration tests";

test(
  "integration: connect to a live server, spawn, and read perception",
  { skip: skipReason, timeout: 60_000 },
  async () => {
    const cfg = loadConfig({
      ENABLE_LIVE_EXECUTION: "true",
      MINECRAFT_HOST: HOST,
      MINECRAFT_PORT: process.env.MC_TEST_PORT ?? "25565",
      MINECRAFT_USERNAME: process.env.MC_TEST_USERNAME ?? "AgentTest",
      MINECRAFT_AUTH: process.env.MC_TEST_AUTH ?? "offline",
    });
    const logger = createLogger({ console: false });
    const bot = new LiveBot(cfg, { logger });

    const adapter = await bot.connect();
    try {
      const pos = adapter.getPosition();
      assert.equal(typeof pos.x, "number");
      assert.equal(typeof pos.y, "number");
      assert.equal(typeof pos.z, "number");
      assert.ok(Array.isArray(adapter.listItems()));
      assert.ok(["overworld", "nether", "end"].includes(adapter.getDimension()));
    } finally {
      bot.disconnect();
    }
  },
);
