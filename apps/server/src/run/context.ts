import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import type { AgentRunToolCallRow } from "../db/schema.js";
import { UNKNOWN_RESULT } from "./prompt.js";
import { isQuestion } from "./requests.js";
import type { RunState } from "./store.js";

/**
 * Keeps a run within the context window of its model: every tool result is
 * capped before it is stored, and what is sent to the model leaves out the
 * oldest results once the conversation nears the limit. The request follows
 * from what is stored alone, so it is the same after a restart.
 */

/** The longest tool result, including the marker of what was cut out. */
export const MAX_RESULT_LENGTH = 30_000;
/** Room for the marker. */
const MARKER_LENGTH = 200;

/**
 * There is no tokenizer for whatever model a gateway serves, so tokens are
 * estimated from the size of the request as JSON in UTF-8. Prose has about 4
 * bytes per token, and logs, JSON and other scripts closer to 3. Denser text
 * (IDs, hashes) is made up for by the usage the gateway reports, see underestimate().
 */
const BYTES_PER_TOKEN = 3;
/** Tokens kept free for the model's response, but never more than a quarter of the limit. */
const RESERVED_FOR_OUTPUT = 8_000;

const format = (count: number) => count.toLocaleString("en-US");

/** Cuts the middle out of a tool result that is too long. Secrets must have been removed already: a cut could leave an unrecognisable part of one. */
export function capResult(result: string): string {
  if (result.length <= MAX_RESULT_LENGTH) return result;
  const half = (MAX_RESULT_LENGTH - MARKER_LENGTH) / 2;
  let start = half;
  let end = result.length - half;
  // Never through the middle of a character that takes two code units.
  if (/[\uD800-\uDBFF]/.test(result[start - 1]!)) start--;
  if (/[\uDC00-\uDFFF]/.test(result[end]!)) end++;
  return `${result.slice(0, start)}\n\n[${format(end - start)} characters removed here by Hermano: the result was too long. If you need them, make a narrower query, e.g. with a filter or a limit.]\n\n${result.slice(end)}`;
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

function buildMessages(run: RunState, leftOut: Set<number>): ChatCompletionMessageParam[] {
  return [
    { role: "system", content: run.systemPrompt },
    ...run.steps.flatMap((step) => [
      step.message,
      ...(step.kind === "turn" ? step.calls.map((call) => resultMessage(call, leftOut.has(call.id) ? placeholder(call.result ?? "") : (call.result ?? ""))) : []),
    ]),
  ];
}

/**
 * The conversation as it is sent to the model, along with `tools`: every tool
 * call of a turn is followed by its result. If it would get too close to the
 * context limit, as many of the oldest results as necessary are replaced with
 * placeholders. The most recent ones never are: those of the last turn that made
 * any calls, which the model has yet to act on. Returns the reason if it doesn't fit even so.
 */
export function toMessages(run: RunState, tools: ChatCompletionTool[]): { messages: ChatCompletionMessageParam[]; estimatedTokens: number } | { tooLong: string } {
  const reserved = Math.min(RESERVED_FOR_OUTPUT, Math.floor(run.contextLimit / 4));
  const turns = run.steps.filter((step) => step.kind === "turn");
  const missed = turns.map((turn) => turn.underestimatedTokens).filter((tokens) => tokens !== null).at(-1) ?? 0;
  const available = run.contextLimit - reserved - missed;

  const leftOut = new Set<number>();
  let size = sizeOf(buildMessages(run, leftOut)) + sizeOf(tools);
  const older = turns.filter((turn) => turn.calls.length > 0).slice(0, -1).flatMap((turn) => turn.calls);
  for (const call of older) {
    if (toTokens(size) <= available) break;
    const result = call.result ?? "";
    const saved = sizeOf(result) - sizeOf(placeholder(result));
    if (saved <= 0 || isIrreplaceable(call)) continue;
    leftOut.add(call.id);
    size -= saved;
  }

  const estimatedTokens = toTokens(size);
  if (estimatedTokens > available) {
    return {
      tooLong: `the conversation doesn't fit the model's context window, even without its older tool results: it takes about ${format(estimatedTokens + missed)} tokens, plus ${format(reserved)} reserved for the response, and the profile's contextLimit is ${format(run.contextLimit)}`,
    };
  }
  return { messages: buildMessages(run, leftOut), estimatedTokens };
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
