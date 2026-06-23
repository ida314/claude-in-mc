/**
 * OpenAI-compatible chat client.
 *
 * Speaks the `/chat/completions` wire protocol that nearly every local and
 * hosted server implements (OpenAI, Ollama, vLLM, LM Studio, llama.cpp,
 * Together, Groq, ...). It is configured purely from a base URL + optional API
 * key + model id, so it is NOT OpenAI-specific: point it at `localhost` for a
 * local model, or at a cloud endpoint via env vars.
 *
 * No SDK dependency — it uses `fetch` (injectable for tests). An empty API key
 * is allowed, since local servers usually need none; tests never hit the
 * network (they inject a fetch stub or use the mock client instead).
 */

import { LlmError, type ChatRequest, type ChatResponse, type LlmClient } from "./types.js";

/** The subset of the `fetch` signature we depend on (so it can be stubbed). */
export type FetchLike = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  text(): Promise<string>;
}>;

export interface OpenAiClientOptions {
  /** Base URL including the API version path, e.g. "http://localhost:1234/v1". */
  baseUrl: string;
  /** Model id to request. */
  model: string;
  /** Bearer token; may be empty for local servers. */
  apiKey?: string;
  /** Request timeout in milliseconds. Default 60s. */
  timeoutMs?: number;
  /** Injectable fetch (defaults to the global). */
  fetchImpl?: FetchLike;
  /** Provider tag override for logs. */
  provider?: string;
}

/** Shape of the relevant fields in an OpenAI-compatible completion payload. */
interface CompletionPayload {
  model?: string;
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export class OpenAiCompatibleClient implements LlmClient {
  readonly provider: string;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(opts: OpenAiClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.model = opts.model;
    this.apiKey = opts.apiKey ?? "";
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.provider = opts.provider ?? "openai-compatible";
    const f = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined);
    if (!f) {
      throw new LlmError("NO_CLIENT", "No fetch implementation available; pass fetchImpl.");
    }
    this.fetchImpl = f;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const url = `${this.baseUrl}/chat/completions`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const body: Record<string, unknown> = {
      model: this.model,
      messages: request.messages,
      temperature: request.temperature ?? 0.2,
    };
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.stop && request.stop.length) body.stop = request.stop;
    // Best-effort structured output; servers that don't support it ignore it.
    if (request.jsonMode) body.response_format = { type: "json_object" };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      const aborted = (err as { name?: string }).name === "AbortError";
      throw new LlmError(
        aborted ? "TIMEOUT" : "NETWORK",
        aborted
          ? `LLM request timed out after ${this.timeoutMs}ms`
          : `LLM request failed: ${(err as Error).message}`,
        { cause: err },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new LlmError(
        "HTTP_ERROR",
        `LLM server returned ${res.status} ${res.statusText}${detail ? `: ${detail.slice(0, 500)}` : ""}`,
        { status: res.status },
      );
    }

    const text = await res.text();
    let payload: CompletionPayload;
    try {
      payload = JSON.parse(text) as CompletionPayload;
    } catch (err) {
      throw new LlmError("BAD_RESPONSE", "LLM response was not valid JSON", { cause: err });
    }

    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new LlmError("BAD_RESPONSE", "LLM response had no message content");
    }

    const usage = payload.usage
      ? {
          ...(payload.usage.prompt_tokens !== undefined ? { promptTokens: payload.usage.prompt_tokens } : {}),
          ...(payload.usage.completion_tokens !== undefined
            ? { completionTokens: payload.usage.completion_tokens }
            : {}),
          ...(payload.usage.total_tokens !== undefined ? { totalTokens: payload.usage.total_tokens } : {}),
        }
      : undefined;

    return {
      content,
      model: payload.model ?? this.model,
      ...(usage ? { usage } : {}),
      raw: payload,
    };
  }
}
