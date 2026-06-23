import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MockLlmClient,
  OpenAiCompatibleClient,
  LlmError,
  type FetchLike,
} from "../src/llm/index.js";

test("MockLlmClient returns a fixed response and records requests", async () => {
  const client = new MockLlmClient({ responder: "hello", model: "m1" });
  const res = await client.chat({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.content, "hello");
  assert.equal(res.model, "m1");
  assert.equal(client.requests.length, 1);
  assert.equal(client.requests[0]?.messages[0]?.content, "hi");
});

test("MockLlmClient consumes a queue then repeats the last entry", async () => {
  const client = new MockLlmClient({ responder: ["a", "b"] });
  assert.equal((await client.chat({ messages: [] })).content, "a");
  assert.equal((await client.chat({ messages: [] })).content, "b");
  assert.equal((await client.chat({ messages: [] })).content, "b");
});

test("MockLlmClient supports a responder function", async () => {
  const client = new MockLlmClient({
    responder: (req, call) => `${call}:${req.messages.length}`,
  });
  assert.equal((await client.chat({ messages: [{ role: "user", content: "x" }] })).content, "0:1");
});

test("OpenAiCompatibleClient posts chat/completions and parses the reply", async () => {
  let seenUrl = "";
  let seenBody: unknown;
  const fetchImpl: FetchLike = async (url, init) => {
    seenUrl = url;
    seenBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () =>
        JSON.stringify({
          model: "local-model",
          choices: [{ message: { content: "result" } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
    };
  };
  const client = new OpenAiCompatibleClient({
    baseUrl: "http://localhost:1234/v1/",
    model: "local-model",
    fetchImpl,
  });
  const res = await client.chat({ messages: [{ role: "user", content: "hi" }], jsonMode: true });
  assert.equal(seenUrl, "http://localhost:1234/v1/chat/completions");
  assert.equal((seenBody as { model: string }).model, "local-model");
  assert.deepEqual((seenBody as { response_format: unknown }).response_format, { type: "json_object" });
  assert.equal(res.content, "result");
  assert.equal(res.usage?.totalTokens, 5);
});

test("OpenAiCompatibleClient throws a typed LlmError on HTTP failure", async () => {
  const fetchImpl: FetchLike = async () => ({
    ok: false,
    status: 500,
    statusText: "Server Error",
    text: async () => "boom",
  });
  const client = new OpenAiCompatibleClient({ baseUrl: "http://x/v1", model: "m", fetchImpl });
  await assert.rejects(
    () => client.chat({ messages: [] }),
    (err) => err instanceof LlmError && err.code === "HTTP_ERROR" && err.status === 500,
  );
});

test("OpenAiCompatibleClient does not require an API key (local servers)", async () => {
  let authHeader: string | undefined;
  const fetchImpl: FetchLike = async (_url, init) => {
    authHeader = init.headers.authorization;
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
    };
  };
  const client = new OpenAiCompatibleClient({ baseUrl: "http://x/v1", model: "m", fetchImpl });
  await client.chat({ messages: [] });
  assert.equal(authHeader, undefined); // no Authorization header when key is empty
});
