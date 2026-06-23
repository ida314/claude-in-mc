/**
 * LLM client abstraction (Run 5).
 *
 * The planner, the (future) skill generator/repair loop, and the fuzzy judge all
 * talk to a language model through this one small interface — never to a vendor
 * SDK directly. That keeps the framework provider-agnostic: a local
 * OpenAI-compatible server (Ollama, vLLM, LM Studio, llama.cpp) and a hosted
 * cloud model are both just an {@link LlmClient}. A {@link MockLlmClient} stands
 * in for tests so the whole pipeline runs with no network and no credentials.
 *
 * The LLM NEVER controls the bot. It only produces text/JSON that deterministic
 * code validates (see the planner's strict-JSON schema) before anything acts.
 */

/** A single chat turn. */
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** A chat completion request. Fields beyond `messages` are best-effort hints. */
export interface ChatRequest {
  messages: ChatMessage[];
  /** Sampling temperature; lower is more deterministic. */
  temperature?: number;
  /** Cap on generated tokens. */
  maxTokens?: number;
  /**
   * Ask the server to constrain output to a JSON object when it supports it
   * (OpenAI `response_format: { type: "json_object" }`). Always treated as a
   * hint — the caller still validates the result and fails closed.
   */
  jsonMode?: boolean;
  /** Optional stop sequences. */
  stop?: string[];
}

/** A chat completion response. */
export interface ChatResponse {
  /** The assistant message content (text, possibly JSON). */
  content: string;
  /** The model id that produced the response. */
  model: string;
  /** Token accounting, when the server reports it. */
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  /** The raw provider payload, retained for debugging. */
  raw?: unknown;
}

/**
 * A provider-agnostic chat client. Implementations: an OpenAI-compatible HTTP
 * client (local or cloud) and a scripted mock.
 */
export interface LlmClient {
  /** Short provider tag for logs/audit (e.g. "openai-compatible", "mock"). */
  readonly provider: string;
  /** Default model id this client targets. */
  readonly model: string;
  chat(request: ChatRequest): Promise<ChatResponse>;
}

/** Stable failure codes the planner/repair loop can branch on. */
export type LlmErrorCode =
  | "NETWORK"
  | "HTTP_ERROR"
  | "BAD_RESPONSE"
  | "TIMEOUT"
  | "NO_CLIENT";

/** A normalized LLM transport/protocol error. */
export class LlmError extends Error {
  readonly code: LlmErrorCode;
  /** HTTP status, when the failure came from a response. */
  readonly status: number | undefined;

  constructor(code: LlmErrorCode, message: string, opts: { status?: number; cause?: unknown } = {}) {
    super(message);
    this.name = "LlmError";
    this.code = code;
    this.status = opts.status;
    if (opts.cause !== undefined) (this as { cause?: unknown }).cause = opts.cause;
  }
}
