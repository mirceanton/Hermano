import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveTurn } from "@hermano/shared";
import { FakeLlm, type ScriptedTurn } from "./fake-llm.js";
import { withImpatientFetch } from "../lib/patient-fetch.test-helpers.js";
import { LlmClient, LlmError } from "./llm.js";

const running: FakeLlm[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(running.splice(0).map((llm) => llm.stop()));
});

async function complete(turn: ScriptedTurn | (() => Promise<ScriptedTurn>), { apiKey, redact = (text: string) => text }: { apiKey?: string; redact?: (text: string) => string } = {}) {
  const llm = await new FakeLlm([turn]).start();
  running.push(llm);
  const client = new LlmClient({ name: "gateway", baseUrl: llm.baseUrl, apiKey }, redact);
  const result = await client
    .complete({ model: "m", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "secret__tool" } }] }, new AbortController().signal)
    .catch((err: unknown) => err as LlmError);
  return { llm, result };
}

describe("LlmClient", () => {
  it("sends no credentials when none are configured, whatever OPENAI_* variables are set", async () => {
    vi.stubEnv("OPENAI_API_KEY", "leak");
    vi.stubEnv("OPENAI_ORG_ID", "leak");
    vi.stubEnv("OPENAI_PROJECT_ID", "leak");
    vi.stubEnv("OPENAI_BASE_URL", "http://leak.test");
    const { llm } = await complete({ content: "hello" });
    expect(llm.requests[0]!.headers.authorization).toBeUndefined();
    expect(JSON.stringify(llm.requests[0]!.headers)).not.toContain("leak");
  });

  it("returns a message that can be sent back: extras are kept, response-only and empty fields are not", async () => {
    const { result } = await complete({ content: "hello", extra: { reasoning_content: "thinking", annotations: [], audio: null } });
    expect(result).toEqual({
      message: { role: "assistant", content: "hello", reasoning_content: "thinking" },
      text: "hello",
      reasoning: "thinking",
      toolCalls: [],
      usage: { input: 10, output: 5 },
    });
  });

  it("gives every tool call an ID of its own", async () => {
    const { result } = await complete({ calls: [{ name: "a", id: "" }, { name: "b", id: "same" }, { name: "c", id: "same" }] });
    const { message, toolCalls } = result as Exclude<typeof result, LlmError>;
    expect(new Set(toolCalls.map((call) => call.callId)).size).toBe(3);
    expect(toolCalls.every((call) => call.callId !== "")).toBe(true);
    expect(message.tool_calls!.map((call) => call.id)).toEqual(toolCalls.map((call) => call.callId));
  });

  it("redacts what the model says, but not the name of a tool it was offered", async () => {
    const { result } = await complete({ content: "secret", calls: [{ name: "secret__tool", args: { a: "secret" } }, { name: "secret__other" }] }, { redact: (text) => text.replaceAll("secret", "***") });
    const { text, toolCalls } = result as Exclude<typeof result, LlmError>;
    expect(text).toBe("***");
    expect(toolCalls.map((call) => [call.name, call.arguments])).toEqual([
      ["secret__tool", '{"a":"***"}'],
      ["***__other", "{}"],
    ]);
  });

  it("redacts the strings inside arguments, whatever they are escaped as, and flags calls it changed", async () => {
    const { result } = await complete(
      {
        calls: [
          { name: "a", args: '{ "id": 12345678901234567890, "tail": 100 }' },
          { name: "b", args: { nested: [{ token: 'p"1\\x' }] } },
          { name: "c", args: { 'p"1\\x': 1 } },
          { name: "d", args: 'not JSON: p"1\\x' },
        ],
      },
      { redact: (text) => text.replaceAll('p"1\\x', "***") },
    );
    const { toolCalls, message } = result as Exclude<typeof result, LlmError>;
    expect(toolCalls.map((call) => [call.arguments, call.argumentsRedacted])).toEqual([
      ['{ "id": 12345678901234567890, "tail": 100 }', false],
      ['{"nested":[{"token":"***"}]}', true],
      ['{"***":1}', true],
      ["not JSON: ***", true],
    ]);
    expect(JSON.stringify(message)).not.toMatch(/p\\*"1/);
  });

  it("doesn't keep a secret that parsing the arguments drops or rounds", async () => {
    const secret = "12345678901234567890";
    const { result } = await complete(
      { calls: [{ name: "a", args: `{"q":"${secret}","q":"x"}` }, { name: "b", args: `{"ids":[${secret}]}` }] },
      { redact: (text) => text.replaceAll(secret, "***") },
    );
    const { toolCalls, message } = result as Exclude<typeof result, LlmError>;
    expect(toolCalls.map((call) => [call.arguments, call.argumentsRedacted])).toEqual([
      ['{"q":"x"}', true],
      ['{"ids":["***"]}', true],
    ]);
    expect(JSON.stringify(message)).not.toContain("1234567890");
  });

  it("tolerates arguments sent as an object and empty entries among the tool calls", async () => {
    const tool_calls = [null, { id: "x", type: "function", function: { name: "a", arguments: { ns: "default" } } }, { id: "y", function: null }, { id: "z", function: { name: "b", arguments: null } }];
    const { result } = await complete({ extra: { tool_calls } });
    const { toolCalls, message } = result as Exclude<typeof result, LlmError>;
    expect(toolCalls).toMatchObject([
      { callId: "x", name: "a", arguments: '{"ns":"default"}' },
      { callId: "z", name: "b", arguments: "" },
    ]);
    expect(message.tool_calls).toEqual([
      { id: "x", type: "function", function: { name: "a", arguments: '{"ns":"default"}' } },
      { id: "z", type: "function", function: { name: "b", arguments: "{}" } },
    ]);
  });

  it.each([
    ["counts", { prompt_tokens: 100, completion_tokens: 0, total_tokens: 100 }, { input: 100, output: 0 }],
    ["only one of them", { prompt_tokens: 100 }, { input: 100, output: null }],
    ["nothing", null, { input: null, output: null }],
    ["null counts", { prompt_tokens: null, completion_tokens: null }, { input: null, output: null }],
    ["zeros, which stand for nothing", { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, { input: null, output: null }],
    ["nonsense", { prompt_tokens: "100", completion_tokens: -5 }, { input: null, output: null }],
    ["fractions and huge numbers", { prompt_tokens: 1.5, completion_tokens: 1e300 }, { input: null, output: null }],
    ["something that isn't an object", "12 tokens", { input: null, output: null }],
  ])("reads the usage when the gateway reports %s", async (_, usage, expected) => {
    expect((await complete({ content: "hi", usage })).result).toMatchObject({ usage: expected });
  });

  const failure = (status: number, error: unknown, headers?: Record<string, string>): ScriptedTurn => ({ failure: { status, body: { error }, ...(headers && { headers }) } });

  it.each<[string, ScriptedTurn, boolean]>([
    ["a connection that is closed without a response", { drop: "before" }, true],
    ["a connection that breaks during the response", { drop: "during" }, true],
    ["a timeout", failure(408, { message: "timeout" }), true],
    ["a conflict", failure(409, { message: "lock timeout" }), true],
    ["a rate limit", failure(429, { message: "You exceeded your current quota, retry in 20s", code: 429, status: "RESOURCE_EXHAUSTED" }), true],
    ["a server error", failure(500, { message: "oops" }), true],
    ["an overloaded provider", failure(529, { message: "Overloaded" }), true],
    ["a proxy's error page", { failure: { status: 502, body: "<html>Bad Gateway</html>" } }, true],
    ["a rate limit in a 200", failure(200, { message: "slow down", code: 429 }), true],
    ["a server error in a 200", failure(200, { message: "upstream", code: "503" }), true],
    ["an overloaded provider in a 200", failure(200, { message: "busy", type: "overloaded_error" }), true],
    ["a used up quota", failure(429, { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" }), false],
    ["a used up budget", failure(429, { message: "Budget has been exceeded!", type: "budget_exceeded", code: "429" }), false],
    ["a request that never fits the rate limit", failure(429, { message: "Request too large for m on tokens per min (TPM): Limit 10000, Requested 12000", code: "rate_limit_exceeded" }), false],
    ["an error the gateway says not to retry", failure(500, { message: "no" }, { "x-should-retry": "false" }), false],
    ["a bad key", failure(401, { message: "bad key" }), false],
    ["a lack of credit", failure(402, { message: "no credit" }), false],
    ["a missing permission", failure(403, { message: "no" }), false],
    ["an unknown model", failure(404, { message: "no such model" }), false],
    ["an invalid request", failure(400, { message: "bad request" }), false],
    ["an invalid request in a 200", failure(200, { message: "bad request", code: 400 }), false],
    ["a request that is too long", failure(400, { message: "x", code: "context_length_exceeded" }), false],
    ["an overloaded provider in a 200, in words only", { failure: { status: 200, body: { error: "overloaded" } } }, true],
    ["a provider that failed during the turn", { failure: { status: 200, body: { choices: [{ finish_reason: "error", message: { role: "assistant", content: "" }, error: { code: 502, message: "Provider returned error" } }] } } }, true],
    ["a provider that refused the turn", { failure: { status: 200, body: { choices: [{ message: { role: "assistant", content: "" }, error: { code: 400, message: "bad tools" } }] } } }, false],
    ["a 200 without a message", { failure: { status: 200, body: { choices: [] } } }, false],
  ])("knows whether trying again can help after %s, without doing so itself", async (_name, turn, retryable) => {
    const { llm, result } = await complete(turn);
    expect(result).toBeInstanceOf(LlmError);
    expect((result as LlmError).retryable).toBe(retryable);
    expect(llm.requests).toHaveLength(1);
  });

  it("can be tried again when there is no connection", async () => {
    const llm = await new FakeLlm([]).start();
    await llm.stop();
    const client = new LlmClient({ name: "gateway", baseUrl: llm.baseUrl, apiKey: undefined }, (text) => text);
    const error = await client.complete({ model: "m", messages: [], tools: [] }, new AbortController().signal).catch((err: unknown) => err);
    expect(error).toMatchObject({ retryable: true, retryAfterMs: null, message: expect.stringContaining("ECONNREFUSED") });
  });

  it.each([
    ["seconds", { "retry-after": "120" }, 120_000],
    ["a date", { "retry-after": "Thu, 24 Dec 2026 12:10:00 GMT" }, 600_000],
    ["a date in the past", { "retry-after": "Thu, 24 Dec 2026 11:00:00 GMT" }, 0],
    ["milliseconds", { "retry-after-ms": "1500", "retry-after": "2" }, 1500],
    ["nonsense", { "retry-after": "soon" }, null],
    ["nonsense that a lenient parser takes for a date", { "retry-after": "soon 5" }, null],
    ["a negative number", { "retry-after": "-5" }, null],
    ["a date in the obsolete format", { "retry-after": "Thursday, 24-Dec-26 12:10:00 GMT" }, 600_000],
    ["nothing", {}, null],
  ])("passes on when to try again, given as %s", async (_name, headers, expected) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T12:00:00Z") });
    try {
      expect((await complete(failure(503, { message: "busy" }, headers))).result).toMatchObject({ retryable: true, retryAfterMs: expected });
    } finally {
      vi.useRealTimers();
    }
  });

  it("isn't subject to fetch's own timeouts", async () => {
    const slow = async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { content: "slow" };
    };
    await withImpatientFetch(async () => expect((await complete(slow)).result).toMatchObject({ text: "slow" }));
  });

  it("lets the SDK's own timeout never come before a dispatch timeout", () => {
    const client = new LlmClient({ name: "g", baseUrl: "http://g.test", apiKey: undefined }, (text) => text);
    expect(client.timeoutMs).toBe(2 ** 31 - 1);
  });

  it.each([
    ["an error status", { failure: { status: 404, body: { error: { message: "no such model" } } } }, "the LLM request failed: HTTP 404 no such model"],
    ["an error in a 200", { failure: { status: 200, body: { error: { message: "upstream is down" } } } }, "the LLM request failed: upstream is down"],
    ["an error in a 200 that is only a text", { failure: { status: 200, body: { error: "overloaded" } } }, "the LLM request failed: overloaded"],
    ["an error in a 200 without a text", { failure: { status: 200, body: { error: { code: 502 } } } }, 'the LLM request failed: {"code":502}'],
    ["an error of a choice", { failure: { status: 200, body: { choices: [{ message: { role: "assistant", content: "" }, error: { message: "provider gone" } }] } } }, "the LLM request failed: provider gone"],
    ["a 200 without a message", { failure: { status: 200, body: { choices: [] } } }, "the LLM request failed: the response contains no message"],
  ])("explains %s", async (_name, turn, message) => {
    const { result } = await complete(turn);
    expect(result).toBeInstanceOf(LlmError);
    expect((result as LlmError).message).toBe(message);
  });

  it.each([
    [400, { message: "Too much.", code: "context_length_exceeded" }],
    [400, { message: "This model's maximum context length is 8192 tokens, however you requested 9000 tokens" }],
    [400, { message: "prompt is too long: 210000 tokens > 200000 maximum" }],
    [400, { message: "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576)." }],
    [400, { message: "the request exceeds the available context size", type: "exceed_context_size_error" }],
    [413, { message: "Payload Too Large" }],
    [400, { message: "input length and `max_tokens` exceed context limit: 199000 + 8000 > 200000" }],
    [400, { message: "This model's maximum prompt length is 131072 but the request contains 140000 tokens." }],
    [422, { message: "Input validation error: `inputs` tokens + `max_new_tokens` must be <= 4097. Given: 5000 `inputs` tokens" }],
    [400, { message: "Your input exceeds the context window of this model." }],
    [400, { message: "Please reduce the length of the messages or completion." }],
    [400, { message: "Range of input length should be [1, 30720]" }],
    [400, { message: "The input (9000 tokens) is longer than the model's context length (8192 tokens)." }],
    [400, { message: "The number of tokens to keep from the initial prompt is greater than the context length. Try to load the model with a larger context length" }],
    [400, { message: "litellm.ContextWindowExceededError: litellm.BadRequestError: upstream said no" }],
    [400, { message: "Upstream error: context_length_exceeded" }],
    [200, { message: "Upstream failed.", code: 500, type: "context_length_exceeded" }],
    [200, { message: "maximum context length exceeded" }],
  ])("says so when the gateway rejects a request as too long: HTTP %i %o", async (status, error) => {
    const { result } = await complete({ failure: { status, body: { error } } });
    expect((result as LlmError).message).toMatch(/^the LLM request failed: the conversation is too long for the model; .*contextLimit/);
    expect((result as LlmError).message).toContain(error.message);
    expect((result as LlmError).tooLong).toBe(true);
  });

  it.each([
    [413, { message: "Request too large for tokens per minute", code: "rate_limit_exceeded" }],
    [413, { message: "Request too large for model on tokens per min (TPM): Limit 30000" }],
    [200, { message: "Request too large for model on tokens per min (TPM): Limit 30000" }],
    [200, { message: "Your input is too long for now", code: 429 }],
    [200, { message: "Your input is too long for now", code: "429" }],
    [400, { message: "Rate limit: too many tokens in the last minute" }],
    [400, { message: `invalid tool arguments: {"q":"grep context_length_exceeded nginx.log"}` }],
    [200, { message: "litellm.APIError: worker died while handling ContextWindowExceededError", code: 500 }],
    [200, { message: "failed to load model: unable to allocate context size 8192: out of memory", code: 500 }],
    [200, { message: "This model's maximum context length could not be determined", code: 502 }],
    [400, { message: `invalid tool arguments: {"q":"grep 'request too large' nginx.log"}` }],
    [400, { message: `invalid tool arguments: {"q":"prompt is too long: 9 tokens"}` }],
  ])("doesn't take another problem for a request that is too long: HTTP %i %o", async (status, error) => {
    const { result } = await complete({ failure: { status, body: { error } } });
    expect(result).toBeInstanceOf(LlmError);
    expect((result as LlmError).tooLong).toBe(false);
    expect((result as LlmError).message).not.toContain("contextLimit");
  });

  describe("streaming", () => {
    const delta = (fields: object, rest: object = {}) => ({ choices: [{ index: 0, delta: fields, ...rest }] });
    const done = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };

    /** Requests a turn from an LLM with this script, and returns what was shown of it meanwhile. */
    async function watch(script: ScriptedTurn[], redactPartial?: (text: string) => string, turns = 1) {
      const llm = await new FakeLlm(script).start();
      running.push(llm);
      const client = new LlmClient({ name: "gateway", baseUrl: llm.baseUrl, apiKey: undefined }, (text) => text, redactPartial);
      const seen: LiveTurn[] = [];
      const request = { model: "m", messages: [], tools: [{ type: "function" as const, function: { name: "k8s__get" } }] };
      let result: unknown;
      for (let i = 0; i < turns; i++) result = await client.complete(request, new AbortController().signal, (read) => seen.push(read())).catch((err: unknown) => err);
      return { llm, seen, result };
    }

    it("shows a turn while it is written", async () => {
      const { llm, seen, result } = await watch([{ content: "hello", extra: { reasoning_content: "thinking" }, calls: [{ name: "k8s__get", args: { a: 1 } }, { name: "made_up" }] }], (text) => text);
      expect(llm.requests[0]!.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
      expect(seen.map(({ text }) => text)).toEqual(expect.arrayContaining(["", "he", "hello"]));
      expect(seen.at(-1)).toEqual({ reasoning: "thinking", text: "hello", tools: ["k8s__get", ""] });
      expect(result).toMatchObject({ text: "hello", reasoning: "thinking", usage: { input: 10, output: 5 } });
    });

    it("shows no text unless it can be redacted", async () => {
      const { seen } = await watch([{ content: "secret" }]);
      expect(seen.every(({ text }) => text === "")).toBe(true);
    });

    it("accepts an answer in one piece", async () => {
      expect((await watch([{ content: "hello", whole: true }])).result).toMatchObject({ text: "hello", usage: { input: 10, output: 5 } });
    });

    const refusal = (message: string): ScriptedTurn => ({ failure: { status: 400, body: { error: { message } } } });

    it.each([
      ["the usage in a stream", "Unknown parameter: stream_options", { stream: true }],
      ["streams", "Your organization must be verified to stream this model.", {}],
    ])("does without when a gateway refuses %s, and remembers that", async (_, message, expected) => {
      const { llm, result } = await watch([refusal(message), { content: "a" }, { content: "b" }], undefined, 2);
      expect(result).toMatchObject({ text: "b" });
      expect(llm.requests).toHaveLength(3);
      for (const { body } of llm.requests.slice(1)) {
        const { model: _model, messages: _messages, tools: _tools, ...rest } = body;
        expect(rest).toEqual(expected);
      }
    });

    it.each([
      ["an overloaded provider", { error: { message: "busy", type: "overloaded_error" } }, { retryable: true, message: "the LLM request failed: busy" }],
      ["an error in words only", { error: "overloaded" }, { retryable: true, message: "the LLM request failed: overloaded" }],
      ["an error of a choice", delta({}, { finish_reason: "error", error: { code: 502, message: "gone" } }), { retryable: true, message: "the LLM request failed: gone" }],
      ["a bad request", { error: { message: "bad", code: 400 } }, { retryable: false }],
      ["a conversation that is too long", { error: { message: "x", code: "context_length_exceeded" } }, { tooLong: true }],
      ["an end without a reason", undefined, { retryable: true, message: "the LLM request failed: the response broke off" }],
    ])("fails when a stream has %s halfway", async (_, chunk, expected) => {
      const { result } = await watch([{ chunks: [delta({ content: "Let me" }), chunk] }]);
      expect(result).toBeInstanceOf(LlmError);
      expect(result).toMatchObject(expected);
    });

    it.each([
      ["before its first piece", []],
      ["after pieces that report the usage so far", [{ ...delta({ content: "Let me" }), usage: { prompt_tokens: 10, completion_tokens: 2 } }]],
    ])("can be tried again when a stream is closed %s", async (_, chunks) => {
      const { result } = await watch([{ chunks }]);
      expect(result).toMatchObject({ retryable: true, message: "the LLM request failed: the response broke off" });
    });

    it("takes the usage in a chunk of its own for the end of a turn", async () => {
      const usage = { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } };
      const { result } = await watch([{ chunks: [delta({ content: "hello" }), usage] }]);
      expect(result).toMatchObject({ text: "hello", usage: { input: 10, output: 2 } });
    });

    it("stops in the middle of a stream when the signal aborts", async () => {
      const llm = await new FakeLlm([{ chunks: [delta({ content: "Let me" }), new Promise(() => {}), done] }]).start();
      running.push(llm);
      const controller = new AbortController();
      const reason = new Error("enough");
      const client = new LlmClient({ name: "gateway", baseUrl: llm.baseUrl, apiKey: undefined }, (text) => text);
      await expect(client.complete({ model: "m", messages: [], tools: [] }, controller.signal, () => controller.abort(reason))).rejects.toBe(reason);
      await vi.waitFor(() => expect(llm.aborted).toBe(1));
    });
  });
});
