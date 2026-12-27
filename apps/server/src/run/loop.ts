import type { RunLimits } from "../config.js";
import type { DbClient } from "../db/client.js";
import type { AgentRunToolCallRow } from "../db/schema.js";
import { getDelegation, yoloAuthor, type OutcomeReport } from "../delegate/queries.js";
import { sleep } from "../lib/backoff.js";
import { McpServerError } from "../mcp/client.js";
import { inputQuestion } from "./approval.js";
import { ASK_TOOL, parseQuestions } from "./ask.js";
import { toMessages, underestimate } from "./context.js";
import { LlmError, parseArguments, type LlmClient, type LlmTurn } from "./llm.js";
import { reachedLimits } from "./limits.js";
import { INTERRUPTED_WAIT_RESULT, LIMIT_RESULT, REPORT_REMINDER, UNKNOWN_RESULT } from "./prompt.js";
import { parseReport, REPORT_TOOL, REPORT_TOOL_NAME } from "./report.js";
import { isQuestion, isValidQuestion } from "./requests.js";
import { loadRun, markCallStarted, requestInput, saveCallResult, saveDecisions, saveReport, saveServerStatus, saveTurn, saveUserMessage, type RunState } from "./store.js";
import { requestTurn } from "./retry.js";
import type { RunTools } from "./tools.js";
import { parseWait, WAIT_TOOL, WAIT_TOOL_NAME, waitResult } from "./wait.js";

/**
 * Why the loop stopped by itself. A reported outcome has already been stored
 * with the delegation. A run awaiting input continues, by running the loop
 * again, once a person has answered: `question` is what they were asked.
 */
export type RunEnd = { type: "reported"; report: OutcomeReport } | { type: "unreported" | "limit_exceeded" | "failed"; summary: string } | { type: "awaiting_input"; question: string };

/** Another process, which should have been stopped first, is running the same delegation. It is that one's to finish. */
export class RunTakenOverError extends Error {}

export interface RunContext {
  db: DbClient;
  delegationId: number;
  llm: LlmClient;
  tools: RunTools;
  limits: RunLimits;
  /** Called with what is holding the run up, and with null once nothing is anymore. */
  onProblem: (problem: string | null) => void;
  /** Stops the run, including a request in flight; its reason is thrown. Nothing is stored after that. */
  signal: AbortSignal;
}

/**
 * Runs the agent on a delegation whose run has been started. Every
 * round takes the one step that follows from what is stored, and stores its
 * result: a tool call that has none yet, else another turn of the model. So it
 * also continues a run that was interrupted by a restart, whatever it was doing.
 * Questions, and calls that need a person's approval, wait until nothing else is left to run.
 * No turn follows the one that reaches a limit. It is only finished if it ends with a report.
 */
export async function runLoop(ctx: RunContext): Promise<RunEnd> {
  const { db, delegationId, tools, limits, signal } = ctx;
  for (;;) {
    signal.throwIfAborted();
    const run = loadRun(db, delegationId);
    const last = run.steps.at(-1);
    const turns = run.steps.filter((step) => step.kind === "turn").length;
    const limit = reachedLimits(turns, getDelegation(db, delegationId)?.totalTokens ?? null, limits);

    const calls = last?.kind === "turn" ? last.calls : [];
    // Any call started below gets a result before the next round, so this one was in progress when Hermano stopped. It may have taken effect: it must never be made again.
    const interrupted = calls.find((call) => call.state === "started");
    if (interrupted) {
      saveCallResult(db, delegationId, interrupted, interrupted.name === WAIT_TOOL_NAME ? INTERRUPTED_WAIT_RESULT : UNKNOWN_RESULT);
      continue;
    }

    if (limit && !willReport(calls)) {
      // The model won't see any result, so nothing is run and nobody is asked.
      const call = calls.find((candidate) => candidate.state !== "done");
      if (!call) {
        const words = calls.length === 0 ? lastWords(run) : null;
        return { type: "limit_exceeded", summary: `the run was stopped because it reached the limit of ${limit}${words ? `\n\nThe agent's last message: ${words}` : ""}` };
      }
      // Of a report, the result says why it isn't accepted.
      if (call.name === REPORT_TOOL_NAME) await executeCall(ctx, call, calls);
      else saveCallResult(db, delegationId, call, LIMIT_RESULT);
      continue;
    }

    if (last?.kind === "turn") {
      const open = callsToFinish(last.calls);
      // Comes first, as it decides what is done with them. Nobody should be asked about a call that can't be made either.
      await tools.reach(open.map((candidate) => candidate.name));
      const toAsk = open.filter((candidate) => mustAsk(ctx, candidate));
      // A wait is usually for what the calls before it set off, so it doesn't overtake those that a person has to decide on.
      const call = open.find((candidate) => !toAsk.includes(candidate) && !(candidate.name === WAIT_TOOL_NAME && toAsk.some(({ id }) => id < candidate.id)));
      if (call) {
        const report = await executeCall(ctx, call, last.calls);
        if (report) return { type: "reported", report };
        continue;
      }
      if (toAsk.length > 0) {
        requestInput(db, delegationId, toAsk);
        return { type: "awaiting_input", question: inputQuestion(toAsk) };
      }
      if (last.calls.length === 0) {
        if (run.steps.some((step) => step.kind === "reminder")) return { type: "unreported", summary: lastWords(run) ?? "the agent finished without reporting an outcome" };
        saveUserMessage(db, delegationId, "reminder", REPORT_REMINDER);
        continue;
      }
    }

    await tools.refresh();
    if (saveServerStatus(db, delegationId, tools.status())) continue;

    const offered = [REPORT_TOOL, ASK_TOOL, WAIT_TOOL, ...tools.definitions()];
    let request = toMessages(run, offered);
    let turn: LlmTurn | undefined;
    let underestimatedTokens: number | null = null;
    while (!turn) {
      if ("tooLong" in request) return { type: "failed", summary: request.tooLong };
      const { messages, estimatedTokens } = request;
      try {
        turn = await requestTurn(ctx, { model: run.model, messages, tools: offered }, turns);
        underestimatedTokens = underestimate(estimatedTokens, turn.usage.input);
      } catch (err) {
        if (!(err instanceof LlmError && err.tooLong)) throw err;
        // The estimate was too low, or the limit too high. Less is sent each time, until nothing more can be left out.
        request = toMessages(run, offered, estimatedTokens);
        if ("tooLong" in request) throw err;
        console.warn(`delegate: the LLM gateway rejected a request of delegation ${delegationId} as too long; trying again with less of its tool results`);
      }
    }
    if (saveTurn(db, delegationId, turn, underestimatedTokens)) {
      console.warn(`delegate: the LLM gateway didn't report the token usage of a turn of delegation ${delegationId}; the token limit only counts what it does report`);
    }
  }
}

/** The calls of a turn to finish next. Those from a report on have to wait for the ones before it, since a report ends the run, unless it will be refused (see executeCall). */
function callsToFinish(calls: AgentRunToolCallRow[]): AgentRunToolCallRow[] {
  const open = calls.filter((call) => call.state !== "done");
  if (calls.some(isValidQuestion)) return open;
  const reportIndex = open.findIndex((call) => call.name === REPORT_TOOL_NAME);
  return reportIndex === -1 ? open : open.slice(0, Math.max(reportIndex, 1));
}

/** Whether finishing a turn's calls ends the run with a report: one that is still to be made and will be accepted (see executeCall). */
function willReport(calls: AgentRunToolCallRow[]): boolean {
  if (calls.some(isValidQuestion)) return false;
  return calls.some((call) => {
    const args = call.name === REPORT_TOOL_NAME && call.state !== "done" && parseArguments(call.arguments);
    return !!args && "report" in parseReport(args);
  });
}

/** Whether a person has to approve a call first or, if it is a question, answer it. Not one that would fail anyway: nobody should be asked about it. */
function mustAsk({ db, delegationId, tools }: RunContext, call: AgentRunToolCallRow): boolean {
  const args = parseArguments(call.arguments);
  // Yolo mode has no say in this: it only approves.
  if (isQuestion(call)) return isValidQuestion(call);
  if (call.name === REPORT_TOOL_NAME || call.name === WAIT_TOOL_NAME || call.decision || call.argumentsRedacted || !args) return false;
  const access = tools.access(call.name, args);
  return "needsApproval" in access && access.needsApproval && !yoloAuthor(getDelegation(db, delegationId));
}

/** Executes a tool call of a turn and stores its result; an error is a result too, for the model to react to. Returns the report if the call ended the run. */
async function executeCall({ db, delegationId, tools, signal }: RunContext, call: AgentRunToolCallRow, turn: AgentRunToolCallRow[]): Promise<OutcomeReport | null> {
  const fail = (error: string) => {
    saveCallResult(db, delegationId, call, `Error: ${error}`);
    return null;
  };

  if (call.decision === "rejected") return fail(`a person rejected this call; it was not made.${call.decisionReason ? ` Reason: ${call.decisionReason}` : ""}`);
  if (isQuestion(call)) {
    // A valid question gets its result from a person instead (see saveAnswers).
    const args = parseArguments(call.arguments);
    const parsed = args ? parseQuestions(args) : { error: "the arguments are not a valid JSON object" };
    if ("error" in parsed) return fail(parsed.error);
    throw new Error("a question can only be answered by a person");
  }
  if (call.name === WAIT_TOOL_NAME) {
    const args = parseArguments(call.arguments);
    const parsed = args ? parseWait(args) : { error: "the arguments are not a valid JSON object" };
    if ("error" in parsed) return fail(parsed.error);
    if (turn.some((other) => other.name === WAIT_TOOL_NAME && other.startedAt)) return fail("you already waited in this turn, so this wait was skipped; check the current state, then wait again if you need to");
    if (!markCallStarted(db, call.id)) throw new RunTakenOverError("another process is already waiting");
    await sleep(parsed.seconds * 1000, signal);
    saveCallResult(db, delegationId, call, waitResult(parsed.seconds));
    return null;
  }
  // The current policy applies, even to a call approved earlier.
  const args = parseArguments(call.arguments);
  const access = call.name === REPORT_TOOL_NAME ? null : tools.access(call.name, args);
  if (access && "refused" in access) return fail(access.refused);
  // Only a report may go ahead without the secret it contained: nothing acts on it.
  if (access && call.argumentsRedacted) return fail("the arguments contained one of Hermano's own credentials, which must not be passed to tools; the tool was not called");

  if (!access) {
    if (!args) return fail("the arguments are not a valid JSON object");
    // The report was written without knowing the answer, which the model would never get to see.
    if (turn.some(isValidQuestion)) return fail("the outcome was not recorded: you asked a question in the same turn; read the answer first, then report");
    const parsed = parseReport(args);
    if ("error" in parsed) return fail(parsed.error);
    if (!saveReport(db, delegationId, call, parsed.report)) throw new Error("the delegation ended before its report was recorded");
    return parsed.report;
  }

  if (access.needsApproval && call.decision !== "approved") {
    const author = yoloAuthor(getDelegation(db, delegationId));
    if (!author) throw new Error(`the call of ${call.name} has not been approved`);
    saveDecisions(db, delegationId, [call], [{ id: String(call.id), approved: true }], author);
  }
  if (!markCallStarted(db, call.id)) throw new RunTakenOverError(`another process is already making the call of ${call.name}`);
  let result: string;
  try {
    result = await access.call(signal);
  } catch (err) {
    if (!(err instanceof McpServerError)) throw err;
    return fail(err.message);
  }
  signal.throwIfAborted();
  saveCallResult(db, delegationId, call, result || "(no output)");
  return null;
}

/** The last thing the model said, if it said anything. */
function lastWords(run: RunState): string | null {
  for (const step of [...run.steps].reverse()) {
    if (step.kind !== "turn") continue;
    const text = typeof step.message.content === "string" ? step.message.content.trim() : "";
    if (text || step.message.refusal) return text || step.message.refusal!;
  }
  return null;
}
