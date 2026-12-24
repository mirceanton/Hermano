import type { DbClient } from "../db/client.js";
import type { AgentRunToolCallRow } from "../db/schema.js";
import { getDelegation, yoloAuthor, type OutcomeReport } from "../delegate/queries.js";
import { McpServerError } from "../mcp/client.js";
import { parseArguments, type LlmClient } from "./llm.js";
import { REPORT_REMINDER } from "./prompt.js";
import { parseReport, REPORT_TOOL, REPORT_TOOL_NAME } from "./report.js";
import { loadRun, markCallStarted, requestApproval, saveCallResult, saveDecisions, saveReport, saveTurn, saveUserMessage, toMessages, type RunState } from "./store.js";
import type { RunTools } from "./tools.js";

/**
 * Why the loop stopped by itself. A reported outcome has already been stored
 * with the delegation. A run awaiting input continues, by running the loop
 * again, once a person has answered: `question` is what they were asked.
 */
export type RunEnd = { type: "reported"; report: OutcomeReport } | { type: "unreported"; summary: string } | { type: "awaiting_input"; question: string };

export interface RunContext {
  db: DbClient;
  delegationId: number;
  llm: LlmClient;
  tools: RunTools;
  /** Stops the run, including a request in flight; its reason is thrown. Nothing is stored after that. */
  signal: AbortSignal;
}

/**
 * Runs the built-in agent on a delegation whose run has been started. Every
 * round takes the one step that follows from what is stored, and stores its
 * result: a tool call that has none yet, else another turn of the model.
 * Calls that need a person's approval wait until nothing else is left to run.
 */
export async function runLoop(ctx: RunContext): Promise<RunEnd> {
  const { db, delegationId, llm, tools, signal } = ctx;
  for (;;) {
    signal.throwIfAborted();
    const run = loadRun(db, delegationId);
    const last = run.steps.at(-1);

    if (last?.kind === "turn") {
      const open = callsToFinish(last.calls);
      const call = open.find((candidate) => !mustAsk(ctx, candidate));
      if (call) {
        const report = await executeCall(ctx, call);
        if (report) return { type: "reported", report };
        continue;
      }
      if (open.length > 0) {
        requestApproval(db, delegationId, open);
        return { type: "awaiting_input", question: approvalQuestion(open) };
      }
      if (last.calls.length === 0) {
        if (run.steps.some((step) => step.kind === "reminder")) return { type: "unreported", summary: lastWords(run) };
        saveUserMessage(db, delegationId, "reminder", REPORT_REMINDER);
        continue;
      }
    }

    const turn = await llm.complete({ model: run.model, messages: toMessages(run), tools: [REPORT_TOOL, ...tools.definitions()] }, signal);
    signal.throwIfAborted();
    saveTurn(db, delegationId, turn);
  }
}

/** The calls of a turn to finish next. Those from a report on have to wait for the ones before it, since a report ends the run. */
function callsToFinish(calls: AgentRunToolCallRow[]): AgentRunToolCallRow[] {
  const open = calls.filter((call) => call.state !== "done");
  const reportIndex = open.findIndex((call) => call.name === REPORT_TOOL_NAME);
  return reportIndex === -1 ? open : open.slice(0, Math.max(reportIndex, 1));
}

/** Whether a person has to approve a call first. Not one that would fail anyway: nobody should be asked about it. */
function mustAsk({ db, delegationId, tools }: RunContext, call: AgentRunToolCallRow): boolean {
  if (call.name === REPORT_TOOL_NAME || call.decision || call.argumentsRedacted || !parseArguments(call.arguments)) return false;
  const access = tools.access(call.name);
  return "needsApproval" in access && access.needsApproval && !yoloAuthor(getDelegation(db, delegationId));
}

/** What a person is asked, for the notification. */
function approvalQuestion(calls: AgentRunToolCallRow[]): string {
  return `Approval needed:\n${calls.map((call) => `- ${call.name} ${call.arguments}`).join("\n")}`;
}

/** Executes a tool call and stores its result; an error is a result too, for the model to react to. Returns the report if the call ended the run. */
async function executeCall({ db, delegationId, tools, signal }: RunContext, call: AgentRunToolCallRow): Promise<OutcomeReport | null> {
  const fail = (error: string) => {
    saveCallResult(db, delegationId, call, `Error: ${error}`);
    return null;
  };

  if (call.decision === "rejected") return fail(`a person rejected this call; it was not made.${call.decisionReason ? ` Reason: ${call.decisionReason}` : ""}`);
  // The current policy applies, even to a call approved earlier.
  const access = call.name === REPORT_TOOL_NAME ? null : tools.access(call.name);
  if (access && "refused" in access) return fail(access.refused);
  const args = parseArguments(call.arguments);
  if (!args) return fail("the arguments are not a valid JSON object");
  // Only a report may go ahead without the secret it contained: nothing acts on it.
  if (access && call.argumentsRedacted) return fail("the arguments contained one of Hermano's own credentials, which must not be passed to tools; the tool was not called");

  if (!access) {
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
  markCallStarted(db, call.id);
  let result: string;
  try {
    result = await access.call(args, signal);
  } catch (err) {
    if (!(err instanceof McpServerError)) throw err;
    return fail(err.message);
  }
  signal.throwIfAborted();
  saveCallResult(db, delegationId, call, result || "(no output)");
  return null;
}

/** The last thing the model said. */
function lastWords(run: RunState): string {
  for (const step of [...run.steps].reverse()) {
    if (step.kind !== "turn") continue;
    const text = typeof step.message.content === "string" ? step.message.content.trim() : "";
    if (text || step.message.refusal) return text || step.message.refusal!;
  }
  return "the agent finished without reporting an outcome";
}
