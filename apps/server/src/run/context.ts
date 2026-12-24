import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import type { AgentRunToolCallRow } from "../db/schema.js";
import { UNKNOWN_RESULT, unreachableServersNotice } from "./prompt.js";
import { isQuestion } from "./requests.js";
import type { RunState } from "./store.js";

/**
 * Keeps a run within the context window of its model: every tool result is
 * capped before it is stored, and what is sent to the model leaves out the
 * oldest results once the conversation nears the limit. The request follows from
 * what is stored alone, so it is the same after a restart.
 */

/** The longest tool result, including the marker of what was cut out. */
export const MAX_RESULT_LENGTH = 30_000;
/** The least that is left of a result of the last turn, if shortening it is what it takes for the request to fit. */
const MIN_RESULT_LENGTH = 1_000;
/** Room for the marker. */
const MARKER_LENGTH = 200;
const MARKER = /\n\n\[([\d,]+) characters removed here by Hermano: [^\]]*\]\n\n/;

/**
 * There is no tokenizer for whatever model a gateway serves, so tokens are
 * estimated from the size of the request as JSON in UTF-8. Prose has about 4
 * bytes per token, and logs, JSON and other scripts closer to 3. Denser text
 * (IDs, hashes) is made up for by the usage the gateway reports, see underestimate().
 */
const BYTES_PER_TOKEN = 3;
/** Tokens kept free for the model's response, but never more than a quarter of the limit. */
const RESERVED_FOR_OUTPUT = 8_000;
/** How much of the space for the conversation is freed at a time. In smaller steps, nearly every turn would change the start of the request, which gateways can't cache then. */
const FREED_AT_ONCE = 1 / 4;
/** How large a request should be at most after one was rejected as too long, compared to that one. */
const AFTER_REJECTION = 3 / 4;

const format = (count: number) => count.toLocaleString("en-US");

/** Cuts the middle out of a tool result that is too long. Secrets must have been removed already: a cut could leave an unrecognisable part of one. */
export function capResult(result: string, maxLength = MAX_RESULT_LENGTH): string {
  if (result.length <= maxLength) return result;
  const half = Math.floor((maxLength - MARKER_LENGTH) / 2);
  let start = half;
  let end = result.length - half;
  // Never through the middle of a character that takes two code units.
  if (/[\uD800-\uDBFF]/.test(result[start - 1]!)) start--;
  if (/[\uDC00-\uDFFF]/.test(result[end]!)) end++;
  // A capped result that is shortened further already misses some.
  const earlier = MARKER.exec(result.slice(start, end));
  const removed = end - start + (earlier ? Number(earlier[1]!.replaceAll(",", "")) - earlier[0].length : 0);
  return `${result.slice(0, start)}\n\n[${format(removed)} characters removed here by Hermano: the result was too long. If you need them, make a narrower query, e.g. with a filter or a limit.]\n\n${result.slice(end)}`;
}

/** What the model is sent instead of an old result. Whether the call failed must not get lost. */
function placeholder(result: string): string {
  return `${result.startsWith("Error: ") ? "Error: " : ""}[An old result of ${format(result.length)} characters was left out by Hermano to save space. If you still need it, query it again, but don't repeat a call that changes something.]`;
}

/** Results that nothing could bring back: what a person said, and that it is unknown whether a call took effect. */
function isIrreplaceable(call: AgentRunToolCallRow): boolean {
  return (isQuestion(call) && call.decidedAt !== null) || call.decision === "rejected" || call.result === UNKNOWN_RESULT;
}

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const toTokens = (bytes: number) => Math.ceil(bytes / BYTES_PER_TOKEN);

function resultMessage(call: AgentRunToolCallRow, content: string): ChatCompletionMessageParam {
  return { role: "tool", tool_call_id: call.callId, content };
}

/** The conversation, with the results in `replaced` (by the ID of the call's row) instead of the stored ones. */
function buildMessages(run: RunState, replaced: Map<number, string>): ChatCompletionMessageParam[] {
  return [
    { role: "system", content: run.systemPrompt + unreachableServersNotice(run.unreachableServers) },
    ...run.steps.flatMap((step) => [step.message, ...(step.kind === "turn" ? step.calls.map((call) => resultMessage(call, replaced.get(call.id) ?? call.result ?? "")) : [])]),
  ];
}

/**
 * The conversation as it is sent to the model, along with `tools`: every tool
 * call of a turn is followed by its result. If it would get too close to the
 * context limit, the oldest results are replaced with placeholders. The most
 * recent ones never are: those of the last turn that made any calls, which the
 * model has yet to act on. If it doesn't fit even so, these are shortened, all to
 * the same length. Returns the reason if that isn't enough either.
 * `rejectedTokens` is the estimate of a request with the same conversation that the gateway found too long.
 */
export function toMessages(run: RunState, tools: ChatCompletionTool[], rejectedTokens = Infinity): { messages: ChatCompletionMessageParam[]; estimatedTokens: number } | { tooLong: string } {
  const reserved = Math.min(RESERVED_FOR_OUTPUT, Math.floor(run.contextLimit / 4));
  const turns = run.steps.filter((step) => step.kind === "turn");
  const missed = turns.map((turn) => turn.underestimatedTokens).filter((tokens) => tokens !== null).at(-1) ?? 0;
  const limit = run.contextLimit - reserved - missed;
  const available = Math.min(limit, Math.floor(rejectedTokens * AFTER_REJECTION));
  const replaceable = turns.filter((turn) => turn.calls.length > 0).map((turn) => turn.calls.filter((call) => !isIrreplaceable(call)));
  const latest = replaceable.pop() ?? [];

  const replaced = new Map<number, string>();
  let size = sizeOf(buildMessages(run, replaced)) + sizeOf(tools);
  const replace = (call: AgentRunToolCallRow, result: string) => {
    size += sizeOf(result) - sizeOf(replaced.get(call.id) ?? call.result ?? "");
    replaced.set(call.id, result);
  };

  const step = (run.contextLimit - reserved) * FREED_AT_ONCE;
  const target = toTokens(size) - Math.ceil(Math.max(toTokens(size) - available, 0) / step) * step;
  for (const call of replaceable.flat()) {
    if (toTokens(size) <= target) break;
    const result = call.result ?? "";
    if (sizeOf(placeholder(result)) < sizeOf(result)) replace(call, placeholder(result));
  }

  if (toTokens(size) > available) {
    const shorten = (maxLength: number) => latest.forEach((call) => replace(call, capResult(call.result ?? "", maxLength)));
    // The longest length that fits.
    let [fits, tooLong] = [MIN_RESULT_LENGTH, MAX_RESULT_LENGTH];
    while (tooLong - fits > 1) {
      const middle = Math.floor((fits + tooLong) / 2);
      shorten(middle);
      if (toTokens(size) <= available) fits = middle;
      else tooLong = middle;
    }
    shorten(fits);
  }

  const estimatedTokens = toTokens(size);
  // After a rejection, the smallest request possible is worth a try even if it is hardly smaller.
  if (estimatedTokens > limit || estimatedTokens >= rejectedTokens) {
    return {
      tooLong: `the conversation doesn't fit the model's context window, even without its older tool results and with the latest ones shortened: it takes about ${format(estimatedTokens + missed)} tokens, plus ${format(reserved)} reserved for the response, and the profile's contextLimit is ${format(run.contextLimit)}`,
    };
  }
  return { messages: buildMessages(run, replaced), estimatedTokens };
}

/**
 * By how many tokens a request was larger than estimated, which is added to the
 * estimate of the next ones; null if the gateway didn't report its size. An
 * estimate that was too high isn't corrected, since some gateways leave cached
 * tokens out. Nor is a report believed that would mean more than one token per byte.
 */
export function underestimate(estimatedTokens: number, reportedTokens: number | null): number | null {
  if (reportedTokens === null) return null;
  return Math.max(Math.min(reportedTokens, estimatedTokens * BYTES_PER_TOKEN) - estimatedTokens, 0);
}
