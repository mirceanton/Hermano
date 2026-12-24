import { randomUUID } from "node:crypto";
import OpenAI, { APIConnectionError, APIError } from "openai";
import type { ChatCompletionAssistantMessageParam, ChatCompletionMessage, ChatCompletionMessageFunctionToolCall, ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import { patientFetch } from "../lib/patient-fetch.js";
import type { LlmConfig } from "../profiles/config.js";

/** Longest error text passed on: a gateway may answer with a whole page. */
const MAX_ERROR_LENGTH = 500;
/** The longest delay a timer can have: the run's signal is what bounds a request, so the SDK's own timeout must never come first. */
const NO_TIMEOUT_MS = 2 ** 31 - 1;

/** A failure to get a turn from the LLM. The message is safe to show: it never contains credentials. */
export class LlmError extends Error {
  /** Whether a shorter conversation could be accepted. */
  readonly tooLong: boolean;
  /** Whether the same request may well succeed later. */
  readonly retryable: boolean;
  /** How long the gateway asked to wait before that; null if it didn't say. */
  readonly retryAfterMs: number | null;

  constructor(message: string, { tooLong = false, retryable = false, retryAfterMs = null }: { tooLong?: boolean; retryable?: boolean; retryAfterMs?: number | null } = {}) {
    super(message);
    this.name = "LlmError";
    this.tooLong = tooLong;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface LlmToolCall {
  callId: string;
  name: string;
  /** JSON as the model wrote it, which isn't necessarily valid. */
  arguments: string;
  /** Whether a secret was removed from the arguments, which are then not what the model asked for. */
  argumentsRedacted: boolean;
}

/** The tokens of one turn as reported by the gateway; null where it reported none. */
export interface TokenUsage {
  input: number | null;
  output: number | null;
}

/** One response of the model. */
export interface LlmTurn {
  /** The message to send back as part of the conversation. */
  message: ChatCompletionAssistantMessageParam;
  text: string;
  reasoning: string;
  toolCalls: LlmToolCall[];
  usage: TokenUsage;
}

export interface LlmRequest {
  model: string;
  messages: ChatCompletionMessageParam[];
  tools: ChatCompletionTool[];
}

/** Talks to one LLM connection. Everything it returns or throws has been stripped of configured secrets. */
export class LlmClient {
  private readonly client: OpenAI;

  constructor(
    llm: LlmConfig,
    private readonly redact: (text: string) => string,
  ) {
    this.client = new OpenAI({
      baseURL: llm.baseUrl,
      // The SDK insists on a key; without one configured, the header isn't sent at all.
      apiKey: llm.apiKey ?? "none",
      ...(!llm.apiKey && { defaultHeaders: { Authorization: null } }),
      // Everything the SDK would otherwise take from OPENAI_* variables that aren't meant for this connection.
      organization: null,
      project: null,
      adminAPIKey: null,
      logLevel: "off",
      fetch: patientFetch,
      timeout: NO_TIMEOUT_MS,
      // Failed requests are only retried by requestTurn(), which knows what the run can afford.
      maxRetries: 0,
    });
  }

  /** How long the SDK itself waits for a response. */
  get timeoutMs(): number {
    return this.client.timeout;
  }

  /** Requests the next turn. Throws an LlmError, or the signal's reason when that aborts. */
  async complete(request: LlmRequest, signal: AbortSignal): Promise<LlmTurn> {
    let response: OpenAI.ChatCompletion;
    try {
      // Wrapped, so listeners don't pile up on a signal that lives as long as the run.
      response = await this.client.chat.completions.create(request, { signal: AbortSignal.any([signal]) });
    } catch (err) {
      signal.throwIfAborted();
      throw this.error(describeError(err), err);
    }
    const choice = response?.choices?.[0];
    const raw = choice?.message;
    // Some gateways report an upstream failure in the body of a 200, or in place of the rest of a turn.
    const failure = (choice as { error?: unknown } | undefined)?.error || (!raw && (response as { error?: unknown } | undefined)?.error);
    if (failure || !raw) {
      // Only a text may as well be a code.
      const reported = typeof failure === "string" ? { message: failure, code: failure } : failure;
      const message = isObject(reported) ? (typeof reported.message === "string" ? reported.message : JSON.stringify(reported)) : "the response contains no message";
      throw this.error(message, reported);
    }
    const offered = new Set(request.tools.map((tool) => (tool.type === "function" ? tool.function.name : "")));
    return { ...toTurn(raw, this.redact, offered), usage: toUsage(response.usage) };
  }

  /** `cause` is what was thrown, or the error in the body of a response. */
  private error(message: string, cause: unknown): LlmError {
    const tooLong = isTooLong(cause);
    const reason = tooLong ? "the conversation is too long for the model; if its context window is smaller than the profile's contextLimit, lower that: " : "";
    return new LlmError(`the LLM request failed: ${reason}${this.redact(message).slice(0, MAX_ERROR_LENGTH)}`, {
      tooLong,
      retryable: !tooLong && isRetryable(cause),
      retryAfterMs: cause instanceof APIError ? retryAfterMs(cause.headers) : null,
    });
  }
}

function describeError(err: unknown): string {
  if (err instanceof Error && isConnectionProblem(err)) {
    // What went wrong is in the innermost cause ("fetch failed" in between says nothing).
    let cause: unknown = err;
    while (cause instanceof Error && cause.cause) cause = cause.cause;
    const detail = cause instanceof Error && cause !== err ? cause.message || (cause as NodeJS.ErrnoException).code : undefined;
    return detail ? `${err.message} (${detail})` : err.message;
  }
  // An APIError's message already starts with the HTTP status.
  if (err instanceof APIError && err.status !== undefined) return `HTTP ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** The error codes that say a request exceeds the context window. Some gateways only put them in the message, and most have none and just explain it. */
const TOO_LONG_CODE = /context_length_exceeded|exceed_context_size|ContextWindowExceeded|request_too_large/i;
const TOO_LONG_MESSAGE = new RegExp(
  [
    /maximum (context|prompt|input) length/,
    /exceeds? (the |your |this )?((model'?s?|available|maximum) )*context (length|window|size|limit)/,
    /context (length|window|size|limit) (is |was )?exceeded/,
    /(longer|greater|larger) than (the |your |this )?((model'?s?|available|maximum) )*context (length|window|size|limit)/,
    /(prompt|input|conversation) is too long/,
    /(input|prompt) token count .*exceeds/,
    /tokens in the prompt cannot exceed/,
    /inputs` tokens \+ `max_new_tokens` must be/,
    /range of input length should be/,
    /reduce the length of (the|your) (messages|prompt|input)/,
  ]
    .map(({ source }) => source)
    .join("|"),
  "i",
);
/** Errors that may read like one of those: a request too large for a rate limit, and one that quotes what the model wrote. */
const OTHER_PROBLEM = /rate.?limit|per.?min(ute)?\b|last minute|\b[TR]PM\b|\barguments?\b/i;

/** Whether an error, thrown or in the body of a response, says that the request was too long. */
function isTooLong(error: unknown): boolean {
  if (!isObject(error)) return false;
  const { code, type, message } = error;
  const statuses = [Number(error.status), Number(code)];
  if (statuses.includes(429)) return false;
  if ([code, type].some((value) => TOO_LONG_CODE.test(String(value)))) return true;
  // The text of a server's own failure says too little: it may be about loading the model.
  if (statuses.some((status) => status >= 500) || [code, type, message].some((value) => OTHER_PROBLEM.test(String(value)))) return false;
  return statuses.includes(413) || [TOO_LONG_CODE, TOO_LONG_MESSAGE].some((pattern) => pattern.test(String(message)));
}

/** Codes and types with which a gateway says that an account has used up its money or quota, which waiting doesn't bring back. */
const QUOTA_EXHAUSTED = /insufficient_quota|billing_|budget_exceeded|payment_required/i;
/** A single request over the limit per minute: it won't fit in any other minute either. */
const EXCEEDS_RATE_LIMIT = /request too large/i;
const TRANSIENT = /rate.?limit|overloaded|server.?error|unavailable/i;

/** Whether an error, thrown or in the body of a response, is one that can pass by itself. */
function isRetryable(error: unknown): boolean {
  if (isConnectionProblem(error)) return true;
  if (!isObject(error)) return false;
  const { code, type, message } = error;
  if ([code, type].some((value) => QUOTA_EXHAUSTED.test(String(value))) || EXCEEDS_RATE_LIMIT.test(String(message))) return false;
  if (error instanceof APIError) return error.headers?.get("x-should-retry") !== "false" && isTransientStatus(error.status);
  // In the body of a 200, only the error itself can say what the status should have been.
  return [code, error.status].some((value) => isTransientStatus(Number(value))) || [code, type].some((value) => TRANSIENT.test(String(value)));
}

/** The same ones as the SDK's own retries. */
function isTransientStatus(status: number | undefined): boolean {
  return status !== undefined && (status === 408 || status === 409 || status === 429 || (status >= 500 && status < 600));
}

/** Whether there was no connection, or it broke before the whole response had arrived. */
function isConnectionProblem(error: unknown): boolean {
  if (error instanceof APIConnectionError) return true;
  // The SDK doesn't wrap what goes wrong while it reads the body, which fetch reports like this.
  return error instanceof TypeError && error.cause instanceof Error;
}

/** The dates HTTP allows, apart from one long obsolete format. Date.parse() takes nearly anything for a date. */
const HTTP_DATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*, \d{2}[ -][A-Z][a-z]{2}[ -]\d{2,4} \d{2}:\d{2}:\d{2} GMT$/;

/** What a gateway's headers say about when to try again: a number of seconds or a date, or OpenAI's variant in milliseconds. */
function retryAfterMs(headers: Headers | undefined): number | null {
  const millis = headers?.get("retry-after-ms")?.trim();
  if (millis && /^\d+(\.\d+)?$/.test(millis)) return Number(millis);
  const value = headers?.get("retry-after")?.trim();
  if (!value) return null;
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value) * 1000;
  const at = HTTP_DATE.test(value) ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? null : Math.max(at - Date.now(), 0);
}

/** Response-only fields, which mean nothing (or are refused) in a request. */
const RESPONSE_ONLY = new Set(["annotations", "audio", "function_call"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The arguments of a tool call as an object, or null when they aren't one. No arguments at all count as an empty object. */
export function parseArguments(json: string): Record<string, unknown> | null {
  if (!json.trim()) return {};
  try {
    const value: unknown = JSON.parse(json);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** Redacts every string of a JSON value, keys included, and any number that is itself a secret. */
function redactDeep(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (typeof value === "number") return redact(String(value)) === String(value) ? value : redact(String(value));
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactDeep(item, redact)]));
  return value;
}

/** A call's arguments as JSON without secrets. Unless something had to be removed, they stay exactly as the model wrote them. */
function redactArguments(raw: unknown, redact: (text: string) => string): Pick<LlmToolCall, "arguments" | "argumentsRedacted"> {
  // Some gateways send an object instead of JSON, or nothing for a call without arguments.
  const json = typeof raw === "string" ? raw : JSON.stringify(raw ?? "").replace(/^""$/, "");
  // Redacted value by value: replacing text in the JSON itself could break it, and would miss a secret that is escaped in it.
  const parsed = parseArguments(json);
  if (!parsed) return { arguments: redact(json), argumentsRedacted: redact(json) !== json };
  // Large numbers are redacted as they were written: parsing rounds them, which would leave most of the digits.
  const exact = JSON.parse(json.trim() || "{}", (_key, value, context?: { source?: string }) => {
    const source = typeof value === "number" ? context?.source : undefined;
    return source && redact(source) !== source ? redact(source) : value;
  });
  const after = JSON.stringify(redactDeep(exact, redact));
  // The text itself is checked as well: it may hold a secret that parsing drops, as the value of a repeated key.
  return after === JSON.stringify(parsed) && redact(json) === json ? { arguments: json, argumentsRedacted: false } : { arguments: after, argumentsRedacted: true };
}

/** What a gateway says about a turn's usage, which may be nothing or nonsense. No turn has an empty input, so a count of 0 there is a placeholder, as is one of 0 for the output then. */
function toUsage(usage: unknown): TokenUsage {
  const { prompt_tokens, completion_tokens } = isObject(usage) ? usage : {};
  const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null);
  const input = count(prompt_tokens) || null;
  const output = count(completion_tokens);
  return { input, output: input == null ? output || null : output };
}

function toTurn(raw: ChatCompletionMessage, redact: (text: string) => string, offered: Set<string>): Omit<LlmTurn, "usage"> {
  const callIds = new Set<string>();
  const calls = (Array.isArray(raw.tool_calls) ? raw.tool_calls : [])
    .filter((call) => isObject(call) && "function" in call && isObject(call.function))
    .map((call) => call as ChatCompletionMessageFunctionToolCall)
    .map((call) => {
      // Some gateways leave IDs out or repeat them; results can only be paired by unique ones.
      const callId = call.id && !callIds.has(call.id) ? call.id : `call_${randomUUID()}`;
      callIds.add(callId);
      const { name } = call.function;
      // A name Hermano made up itself isn't redacted, or a header value that is also a server's name would make its tools uncallable.
      return { extra: call, callId, name: offered.has(name) ? name : redact(String(name)), ...redactArguments(call.function.arguments, redact) };
    });

  // The rest of the message is kept as received: some models need their reasoning, or a signature on a call, sent back to them.
  const kept = Object.entries(raw).filter(([key, value]) => value != null && !RESPONSE_ONLY.has(key));
  const message = {
    ...(redactDeep(Object.fromEntries(kept), redact) as object),
    role: "assistant" as const,
    tool_calls: calls.map((call) => ({
      ...(redactDeep(call.extra, redact) as object),
      id: call.callId,
      type: "function" as const,
      // Some gateways fail the whole request over arguments that aren't a JSON object; the call's result says what was wrong with them.
      function: { name: call.name, arguments: parseArguments(call.arguments) && call.arguments.trim() ? call.arguments : "{}" },
    })),
  } as ChatCompletionAssistantMessageParam & Record<string, unknown>;
  if (calls.length === 0) delete message.tool_calls;
  if (calls.length === 0 && !message.content) message.content = "";

  const extras = message as { reasoning_content?: unknown; reasoning?: unknown };
  const reasoning = [extras.reasoning_content, extras.reasoning].find((value) => typeof value === "string" && value.trim() !== "");
  return {
    message,
    text: typeof message.content === "string" && message.content ? message.content : (message.refusal ?? ""),
    reasoning: (reasoning as string | undefined) ?? "",
    toolCalls: calls.map(({ extra: _extra, ...call }) => call),
  };
}
