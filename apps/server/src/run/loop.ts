import type { DbClient } from "../db/client.js";
import type { AgentRunToolCallRow } from "../db/schema.js";
import type { OutcomeReport } from "../delegate/queries.js";
import { McpServerError } from "../mcp/client.js";
import { parseArguments, type LlmClient } from "./llm.js";
import { REPORT_REMINDER } from "./prompt.js";
import { parseReport, REPORT_TOOL, REPORT_TOOL_NAME } from "./report.js";
import { loadRun, markCallStarted, saveCallResult, saveReport, saveTurn, saveUserMessage, toMessages, type RunState } from "./store.js";
import type { RunTools } from "./tools.js";

/** How a run ended by itself. A reported outcome has already been stored with the delegation. */
export type RunEnd = { type: "reported"; report: OutcomeReport } | { type: "unreported"; summary: string };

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
 */
export async function runLoop(ctx: RunContext): Promise<RunEnd> {
  const { db, delegationId, llm, tools, signal } = ctx;
  for (;;) {
    signal.throwIfAborted();
    const run = loadRun(db, delegationId);
    const last = run.steps.at(-1);

    if (last?.kind === "turn") {
      const call = last.calls.find(({ state }) => state !== "done");
      if (call) {
        const report = await executeCall(ctx, call);
        if (report) return { type: "reported", report };
        continue;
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

/** Executes a tool call and stores its result; an error is a result too, for the model to react to. Returns the report if the call ended the run. */
async function executeCall({ db, delegationId, tools, signal }: RunContext, call: AgentRunToolCallRow): Promise<OutcomeReport | null> {
  const fail = (error: string) => {
    saveCallResult(db, delegationId, call, `Error: ${error}`);
    return null;
  };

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
