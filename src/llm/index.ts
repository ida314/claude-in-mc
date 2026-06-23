/**
 * Public surface of the LLM subsystem: the provider-agnostic client interface,
 * an OpenAI-compatible HTTP client, a scripted mock, and a config-driven factory.
 */

import type { Config } from "../config/index.js";
import { OpenAiCompatibleClient, type FetchLike } from "./openai.js";
import type { LlmClient } from "./types.js";

export type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  LlmClient,
  LlmErrorCode,
} from "./types.js";
export { LlmError } from "./types.js";
export { OpenAiCompatibleClient, type OpenAiClientOptions, type FetchLike } from "./openai.js";
export { MockLlmClient, type MockResponder, type MockLlmOptions } from "./mock.js";

/**
 * Build the default LLM client from config (an OpenAI-compatible endpoint,
 * local or cloud, per `LLM_BASE_URL`/`LLM_API_KEY`/`LLM_MODEL`). Tests inject a
 * {@link import("./mock.js").MockLlmClient} instead of calling this.
 */
export function createLlmClient(
  config: Config,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): LlmClient {
  return new OpenAiCompatibleClient({
    baseUrl: config.llm.baseUrl,
    model: config.llm.model,
    apiKey: config.llm.apiKey,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
}
