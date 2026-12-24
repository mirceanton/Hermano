import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { ChatCompletionAssistantMessageParam, ChatCompletionMessageParam, ChatCompletionUserMessageParam } from "openai/resources/chat/completions";
import type { ConversationPart, HitlRequestPart, HitlToolDecision } from "@hermano/shared";
import { buildHitlResponse } from "../a2a/hitl.js";
import type { DbClient } from "../db/client.js";
import { agentRunMessages, agentRuns, agentRunToolCalls, type AgentRunToolCallRow } from "../db/schema.js";
import { appendConversationEntries } from "../delegate/conversation.js";
import { finishWithReport, markAwaitingInput, markResumed, markRunStarted, type OutcomeReport } from "../delegate/queries.js";
import { decisionText } from "./approval.js";
import { parseArguments, type LlmTurn } from "./llm.js";

/**
 * Storage of the built-in agent's runs. Each function saves one step, in the
 * run and in the conversation shown to people, in a single transaction. What
 * loadRun() returns is all the loop knows, so it can continue from any step.
 */

export type RunStep =
  | { kind: "prompt" | "reminder"; message: ChatCompletionUserMessageParam }
  | { kind: "turn"; message: ChatCompletionAssistantMessageParam; calls: AgentRunToolCallRow[] };

export interface RunState {
  systemPrompt: string;
  model: string;
  /** Oldest first; the first is always the prompt. */
  steps: RunStep[];
}

/** Moves a pending delegation to `running`, freezing what the whole run uses. Returns false, storing nothing, if it isn't pending anymore. */
export function startRun(db: DbClient, delegationId: number, run: { systemPrompt: string; model: string; prompt: string }): boolean {
  return db.transaction(() => {
    if (!markRunStarted(db, delegationId)) return false;
    db.insert(agentRuns).values({ delegationId, systemPrompt: run.systemPrompt, model: run.model, createdAt: new Date() }).run();
    saveUserMessage(db, delegationId, "prompt", run.prompt);
    return true;
  });
}

export function loadRun(db: DbClient, delegationId: number): RunState {
  const run = db.select().from(agentRuns).where(eq(agentRuns.delegationId, delegationId)).get();
  if (!run) throw new Error(`delegation ${delegationId} has no run`);
  const messages = db.select().from(agentRunMessages).where(eq(agentRunMessages.delegationId, delegationId)).orderBy(asc(agentRunMessages.id)).all();
  const turnIds = db.select({ id: agentRunMessages.id }).from(agentRunMessages).where(and(eq(agentRunMessages.delegationId, delegationId), eq(agentRunMessages.kind, "turn")));
  const calls = db.select().from(agentRunToolCalls).where(inArray(agentRunToolCalls.messageId, turnIds)).orderBy(asc(agentRunToolCalls.id)).all();
  return {
    systemPrompt: run.systemPrompt,
    model: run.model,
    steps: messages.map(({ id, kind, message }): RunStep =>
      kind === "turn"
        ? { kind, message: message as ChatCompletionAssistantMessageParam, calls: calls.filter((call) => call.messageId === id) }
        : { kind, message: message as ChatCompletionUserMessageParam },
    ),
  };
}

/** The conversation as it is sent to the model: every tool call of a turn is followed by its result. */
export function toMessages(run: RunState): ChatCompletionMessageParam[] {
  return [
    { role: "system", content: run.systemPrompt },
    ...run.steps.flatMap((step): ChatCompletionMessageParam[] => [
      step.message,
      ...(step.kind === "turn" ? step.calls.map((call) => ({ role: "tool" as const, tool_call_id: call.callId, content: call.result ?? "" })) : []),
    ]),
  ];
}

/** Stores a message to the model that isn't its own. */
export function saveUserMessage(db: DbClient, delegationId: number, kind: "prompt" | "reminder", text: string): void {
  db.transaction(() => {
    const { id } = db
      .insert(agentRunMessages)
      .values({ delegationId, kind, message: { role: "user", content: text }, createdAt: new Date() })
      .returning()
      .get();
    appendConversationEntries(db, delegationId, [{ key: `run-message:${id}`, kind: "message", role: "user", parts: [{ type: "text", text }] }]);
  });
}

/** Stores a turn of the model, with its tool calls still to be executed. */
export function saveTurn(db: DbClient, delegationId: number, turn: LlmTurn): void {
  db.transaction(() => {
    const { id } = db.insert(agentRunMessages).values({ delegationId, kind: "turn", message: turn.message, createdAt: new Date() }).returning().get();
    if (turn.toolCalls.length > 0) {
      db.insert(agentRunToolCalls)
        .values(turn.toolCalls.map((call) => ({ ...call, messageId: id })))
        .run();
    }
    const parts: ConversationPart[] = [
      ...(turn.reasoning ? [{ type: "reasoning" as const, text: turn.reasoning }] : []),
      ...(turn.text ? [{ type: "text" as const, text: turn.text }] : []),
      ...turn.toolCalls.map((call) => ({ type: "tool_call" as const, id: call.callId, name: call.name, args: parseArguments(call.arguments) ?? call.arguments })),
    ];
    if (parts.length > 0) appendConversationEntries(db, delegationId, [{ key: `run-message:${id}`, kind: "message", role: "agent", parts }]);
  });
}

/** The request to approve calls, as it is shown to people. A call is identified by its row: its own ID is only unique within a turn. */
function approvalRequest(calls: AgentRunToolCallRow[]): HitlRequestPart {
  return {
    type: "approval_request",
    tools: calls.map((call) => ({ id: String(call.id), name: call.name, args: parseArguments(call.arguments) ?? call.arguments })),
  };
}

/** Asks a person to approve calls, which moves the delegation to `awaiting_input` until they decided on all of them. */
export function requestApproval(db: DbClient, delegationId: number, calls: AgentRunToolCallRow[]): void {
  db.transaction(() => {
    if (!markAwaitingInput(db, delegationId)) throw new Error("the delegation ended before its tool calls could be approved");
    db.update(agentRunToolCalls)
      .set({ approvalRequestedAt: new Date() })
      .where(inArray(agentRunToolCalls.id, calls.map((call) => call.id)))
      .run();
    appendConversationEntries(db, delegationId, [{ key: `run-approval:${calls[0]!.id}`, kind: "message", role: "agent", parts: [approvalRequest(calls)] }]);
  });
}

/** The calls a person was asked to approve and hasn't decided on yet. */
export function pendingApprovals(db: DbClient, delegationId: number): AgentRunToolCallRow[] {
  const turnIds = db.select({ id: agentRunMessages.id }).from(agentRunMessages).where(eq(agentRunMessages.delegationId, delegationId));
  return db
    .select()
    .from(agentRunToolCalls)
    .where(and(inArray(agentRunToolCalls.messageId, turnIds), isNotNull(agentRunToolCalls.approvalRequestedAt), isNull(agentRunToolCalls.decision)))
    .orderBy(asc(agentRunToolCalls.id))
    .all();
}

/**
 * Stores the decisions on `calls`, with who made them, and returns the
 * delegation to `running` if it was waiting for them. Throws an
 * InvalidDecisionError, storing nothing, unless every call is decided exactly once.
 */
export function saveDecisions(db: DbClient, delegationId: number, calls: AgentRunToolCallRow[], decisions: HitlToolDecision[], author: string): void {
  buildHitlResponse(approvalRequest(calls), { type: "tool_approval", decisions });
  db.transaction(() => {
    for (const { id, approved, reason } of decisions) {
      db.update(agentRunToolCalls)
        .set({ decision: approved ? "approved" : "rejected", decisionReason: reason || null, decidedBy: author, decidedAt: new Date() })
        .where(eq(agentRunToolCalls.id, Number(id)))
        .run();
    }
    appendConversationEntries(db, delegationId, [{ key: `run-decision:${calls[0]!.id}`, kind: "decision", role: "user", author, parts: [{ type: "text", text: decisionText(calls, decisions) }] }]);
    markResumed(db, delegationId);
  });
}

/** Records that a call is about to be sent to its MCP server: from here on it may have taken effect. */
export function markCallStarted(db: DbClient, callId: number): void {
  db.update(agentRunToolCalls).set({ state: "started", startedAt: new Date() }).where(eq(agentRunToolCalls.id, callId)).run();
}

/** Stores what the model is told about a call, which completes it. */
export function saveCallResult(db: DbClient, delegationId: number, call: AgentRunToolCallRow, result: string): void {
  db.transaction(() => {
    db.update(agentRunToolCalls).set({ state: "done", result, finishedAt: new Date() }).where(eq(agentRunToolCalls.id, call.id)).run();
    appendConversationEntries(db, delegationId, [
      { key: `run-call:${call.id}`, kind: "message", role: "agent", parts: [{ type: "tool_result", id: call.callId, name: call.name, result }] },
    ]);
  });
}

/** Finishes the delegation with the outcome the agent reported in `call`. Returns false, storing nothing, if it had ended already. */
export function saveReport(db: DbClient, delegationId: number, call: AgentRunToolCallRow, report: OutcomeReport): boolean {
  return db.transaction(() => {
    if (!finishWithReport(db, delegationId, report)) return false;
    saveCallResult(db, delegationId, call, "Outcome recorded.");
    return true;
  });
}
