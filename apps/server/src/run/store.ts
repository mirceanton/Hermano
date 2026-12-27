import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { ChatCompletionAssistantMessageParam, ChatCompletionUserMessageParam } from "openai/resources/chat/completions";
import type { ConversationPart, HitlToolDecision } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import { agentRunMessages, agentRuns, agentRunToolCalls, delegationEntries, delegations, type AgentRunToolCallRow } from "../db/schema.js";
import { appendConversationEntries } from "../delegate/conversation.js";
import { recordInputGiven, recordInputRequested, recordReport, recordRunStarted } from "../delegate/lifecycle.js";
import { getDelegation, type OutcomeReport } from "../delegate/queries.js";
import { answersText, decisionText } from "./approval.js";
import { answersResult } from "./ask.js";
import { capResult } from "./context.js";
import { checkAnswers, checkDecisions } from "./decisions.js";
import { parseArguments, type LlmTurn, type TokenUsage } from "./llm.js";
import { callsAwaitingInput, questionRequest, toRequests } from "./requests.js";
import type { ServerStatus } from "./tools.js";

/**
 * Storage of the agent's runs. Each function saves one step, in the
 * run and in the conversation shown to people, in a single transaction. What
 * loadRun() returns is all the loop knows, so it can continue from any step.
 */

export type RunStep =
  | { kind: "prompt" | "reminder"; message: ChatCompletionUserMessageParam }
  | {
      kind: "turn";
      message: ChatCompletionAssistantMessageParam;
      calls: AgentRunToolCallRow[];
      /** By how many tokens the request for this turn was larger than estimated; null if that is unknown. */
      underestimatedTokens: number | null;
    };

export interface RunState {
  systemPrompt: string;
  model: string;
  /** The size of the model's context window, in tokens. */
  contextLimit: number;
  /** The MCP servers the model is told are unreachable. */
  unreachableServers: string[];
  /** Oldest first; the first is always the prompt. */
  steps: RunStep[];
}

/** Moves a pending delegation to `running`, freezing what the whole run uses. Returns false, storing nothing, if it isn't pending anymore. */
export function startRun(db: DbClient, delegationId: number, run: { systemPrompt: string; model: string; contextLimit: number; prompt: string }): boolean {
  return db.transaction(() => {
    if (!recordRunStarted(db, delegationId)) return false;
    db.insert(agentRuns).values({ delegationId, systemPrompt: run.systemPrompt, model: run.model, contextLimit: run.contextLimit, createdAt: new Date() }).run();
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
    contextLimit: run.contextLimit,
    unreachableServers: run.unreachableServers,
    steps: messages.map(({ id, kind, message, underestimatedTokens }): RunStep =>
      kind === "turn"
        ? { kind, message: message as ChatCompletionAssistantMessageParam, calls: calls.filter((call) => call.messageId === id), underestimatedTokens }
        : { kind, message: message as ChatCompletionUserMessageParam },
    ),
  };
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

/** Adds a note from Hermano to the conversation shown to people. The model doesn't get to see it. A key that was used before stores nothing. */
export function saveNote(db: DbClient, delegationId: number, key: string, text: string): void {
  appendConversationEntries(db, delegationId, [{ key: `run-note:${key}`, kind: "note", role: "system", parts: [{ type: "text", text }] }]);
}

/** When the note with this key was added; null if it wasn't. */
export function getNoteTime(db: DbClient, delegationId: number, key: string): number | null {
  const entry = db
    .select()
    .from(delegationEntries)
    .where(and(eq(delegationEntries.delegationId, delegationId), eq(delegationEntries.key, `run-note:${key}`)))
    .get();
  return entry?.at.getTime() ?? null;
}

/** The MCP servers the model of a run was last told are unreachable; none if the run hasn't started. */
export function getUnreachableServers(db: DbClient, delegationId: number): string[] {
  return db.select().from(agentRuns).where(eq(agentRuns.delegationId, delegationId)).get()?.unreachableServers ?? [];
}

/** Stores which of the profile's MCP servers are unreachable, for the model, with a note about each that changed. Returns false, storing nothing, if none did. */
export function saveServerStatus(db: DbClient, delegationId: number, servers: ServerStatus[]): boolean {
  const before = getUnreachableServers(db, delegationId);
  const after = servers.filter((server) => server.error !== null).map((server) => server.name);
  if (after.length === before.length && after.every((name) => before.includes(name))) return false;
  db.transaction(() => {
    db.update(agentRuns).set({ unreachableServers: after }).where(eq(agentRuns.delegationId, delegationId)).run();
    for (const { name, error } of servers) {
      if ((error !== null) === before.includes(name)) continue;
      const text = error !== null ? `MCP server "${name}" is unreachable, so the agent can't use its tools for now. Hermano keeps trying to reach it. Error: ${error}` : `MCP server "${name}" is reachable again.`;
      saveNote(db, delegationId, randomUUID(), text);
    }
  });
  return true;
}

/** Adds the usage of one turn to a delegation's token counts. Returns whether they became incomplete with it: this is the first turn whose usage is (partly) unknown. */
function addTokenUsage(db: DbClient, delegationId: number, { input, output }: TokenUsage): boolean {
  const delegation = getDelegation(db, delegationId);
  if (!delegation) return false;
  const add = (sum: number | null, tokens: number | null) => (tokens == null ? sum : (sum ?? 0) + tokens);
  const inputTokens = add(delegation.inputTokens, input);
  const outputTokens = add(delegation.outputTokens, output);
  const incomplete = input == null || output == null;
  db.update(delegations)
    .set({ inputTokens, outputTokens, totalTokens: add(inputTokens, outputTokens), tokensIncomplete: delegation.tokensIncomplete || incomplete })
    .where(eq(delegations.id, delegationId))
    .run();
  return incomplete && !delegation.tokensIncomplete;
}

/** Stores a turn of the model, with its tool calls still to be executed, and counts its tokens. `underestimatedTokens` is about the request for it (see RunStep). Returns whether the count became incomplete with it (see addTokenUsage). */
export function saveTurn(db: DbClient, delegationId: number, turn: LlmTurn, underestimatedTokens: number | null): boolean {
  return db.transaction(() => {
    const { id } = db.insert(agentRunMessages).values({ delegationId, kind: "turn", message: turn.message, underestimatedTokens, createdAt: new Date() }).returning().get();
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
    return addTokenUsage(db, delegationId, turn.usage);
  });
}

/** Asks a person to approve calls and answer questions, which moves the delegation to `awaiting_input` until they have done so for all of them. */
export function requestInput(db: DbClient, delegationId: number, calls: AgentRunToolCallRow[]): void {
  db.transaction(() => {
    if (!recordInputRequested(db, delegationId)) throw new Error("the delegation ended before a person could be asked");
    db.update(agentRunToolCalls)
      .set({ inputRequestedAt: new Date() })
      .where(inArray(agentRunToolCalls.id, calls.map((call) => call.id)))
      .run();
    appendConversationEntries(db, delegationId, [{ key: `run-request:${calls[0]!.id}`, kind: "message", role: "agent", parts: toRequests(calls) }]);
  });
}

/** Adds a person's answer to the conversation, and returns the delegation to `running` if that was the last thing it waited for. It then still needs a slot to continue. */
function recordAnswer(db: DbClient, delegationId: number, call: AgentRunToolCallRow, text: string, author: string): void {
  appendConversationEntries(db, delegationId, [{ key: `run-decision:${call.id}`, kind: "decision", role: "user", author, parts: [{ type: "text", text }] }]);
  if (callsAwaitingInput(db, delegationId).length === 0) recordInputGiven(db, delegationId);
}

/**
 * Stores the decisions on `calls`, with who made them, and returns the
 * delegation to `running` if it waits for nothing else. Throws an
 * InvalidDecisionError, storing nothing, unless every call is decided exactly once.
 */
export function saveDecisions(db: DbClient, delegationId: number, calls: AgentRunToolCallRow[], decisions: HitlToolDecision[], author: string): void {
  checkDecisions(calls, decisions);
  db.transaction(() => {
    for (const { id, approved, reason } of decisions) {
      db.update(agentRunToolCalls)
        .set({ decision: approved ? "approved" : "rejected", decisionReason: reason || null, decidedBy: author, decidedAt: new Date() })
        .where(eq(agentRunToolCalls.id, Number(id)))
        .run();
    }
    recordAnswer(db, delegationId, calls[0]!, decisionText(calls, decisions), author);
  });
}

/**
 * Stores a person's answers to an `ask_user` call as its result, with who gave
 * them, and returns the delegation to `running` if it waits for nothing else.
 * Throws an InvalidDecisionError, storing nothing, unless every question is
 * answered, with its own choices if it has any.
 */
export function saveAnswers(db: DbClient, delegationId: number, call: AgentRunToolCallRow, answers: string[][], author: string): void {
  const { questions } = questionRequest(call);
  checkAnswers(questions, answers);
  db.transaction(() => {
    db.update(agentRunToolCalls).set({ decidedBy: author, decidedAt: new Date() }).where(eq(agentRunToolCalls.id, call.id)).run();
    recordAnswer(db, delegationId, call, answersText(questions, answers), author);
    saveCallResult(db, delegationId, call, answersResult(questions, answers));
  });
}

/**
 * Records that a call is about to be sent to its MCP server: from here on it may have taken effect.
 * Returns false, and the call must not be sent, if it isn't pending anymore: another process has taken it.
 */
export function markCallStarted(db: DbClient, callId: number): boolean {
  const { changes } = db
    .update(agentRunToolCalls)
    .set({ state: "started", startedAt: new Date() })
    .where(and(eq(agentRunToolCalls.id, callId), eq(agentRunToolCalls.state, "pending")))
    .run();
  return changes > 0;
}

/** Stores what the model is told about a call, which completes it. A long result is capped, both for the model and in the conversation shown to people. */
export function saveCallResult(db: DbClient, delegationId: number, call: AgentRunToolCallRow, fullResult: string): void {
  const result = capResult(fullResult);
  db.transaction(() => {
    db.update(agentRunToolCalls).set({ state: "done", result, finishedAt: new Date() }).where(eq(agentRunToolCalls.id, call.id)).run();
    appendConversationEntries(db, delegationId, [
      { key: `run-call:${call.id}`, kind: "message", role: "agent", parts: [{ type: "tool_result", id: call.callId, name: call.name, result }] },
    ]);
  });
}

/** Finishes the delegation with the outcome the agent reported in `call`. The run must end after it, for the outcome to be passed on (see runEnded). Returns false, storing nothing, if it had ended already. */
export function saveReport(db: DbClient, delegationId: number, call: AgentRunToolCallRow, report: OutcomeReport): boolean {
  return db.transaction(() => {
    if (!recordReport(db, delegationId, report)) return false;
    saveCallResult(db, delegationId, call, "Outcome recorded.");
    return true;
  });
}
