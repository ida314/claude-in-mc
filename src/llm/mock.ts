/**
 * A scripted {@link LlmClient} for tests and offline dry-runs.
 *
 * It never touches the network. Configure it with a fixed string, a queue of
 * responses (consumed in order), or a responder function that derives a reply
 * from the request — enough to exercise the planner's happy path, its
 * fail-closed handling of malformed JSON, and the repair loop, deterministically.
 */

import type { ChatRequest, ChatResponse, LlmClient } from "./types.js";

export type MockResponder =
  | string
  | string[]
  | ((request: ChatRequest, call: number) => string | Promise<string>);

export interface MockLlmOptions {
  responder: MockResponder;
  model?: string;
  provider?: string;
}

export class MockLlmClient implements LlmClient {
  readonly provider: string;
  readonly model: string;
  private readonly responder: MockResponder;
  private readonly queue: string[];
  private callCount = 0;

  /** Requests this client has seen, for assertions in tests. */
  readonly requests: ChatRequest[] = [];

  constructor(opts: MockLlmOptions) {
    this.responder = opts.responder;
    this.model = opts.model ?? "mock-model";
    this.provider = opts.provider ?? "mock";
    this.queue = Array.isArray(opts.responder) ? [...opts.responder] : [];
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push(request);
    const call = this.callCount++;

    let content: string;
    if (typeof this.responder === "function") {
      content = await this.responder(request, call);
    } else if (Array.isArray(this.responder)) {
      // Consume the queue; repeat the last entry once exhausted.
      content = this.queue.shift() ?? this.responder[this.responder.length - 1] ?? "";
    } else {
      content = this.responder;
    }

    return { content, model: this.model, raw: { mock: true, call } };
  }
}
