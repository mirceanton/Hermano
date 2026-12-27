import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { ChatCompletionAssistantMessageParam } from "openai/resources/chat/completions";
import type { HitlRequest } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import { agentRunMessages, agentRunToolCalls, type AgentRunToolCallRow } from "../db/schema.js";
import { ASK_TOOL_NAME, parseQuestions } from "./ask.js";
import { parseArguments, turnText } from "./llm.js";

/**
 * What a run asks people: to answer its questions (each `ask_user` call is a
 * request of its own) and to approve its other calls (all in one request). A
 * call is identified by its row: its own ID is only unique within a turn.
 */

type QuestionRequest = Extract<HitlRequest, { type: "question_request" }>;
type ApprovalRequest = Extract<HitlRequest, { type: "approval_request" }>;

export function isQuestion(call: AgentRunToolCallRow): boolean {
  return call.name === ASK_TOOL_NAME;
}

/** Whether a call is a question that can be put to a person, rather than one to return to the model as invalid. */
export function isValidQuestion(call: AgentRunToolCallRow): boolean {
  const args = isQuestion(call) && parseArguments(call.arguments);
  return !!args && "questions" in parseQuestions(args);
}

export function questionRequest(call: AgentRunToolCallRow): QuestionRequest {
  const parsed = parseQuestions(parseArguments(call.arguments) ?? {});
  if ("error" in parsed) throw new Error(`tool call ${call.id} is not a valid question`);
  return { type: "question_request", id: String(call.id), questions: parsed.questions };
}

export function approvalRequest(calls: AgentRunToolCallRow[]): ApprovalRequest {
  return {
    type: "approval_request",
    tools: calls.map((call) => ({ id: String(call.id), name: call.name, args: parseArguments(call.arguments) ?? call.arguments })),
  };
}

/** The requests to make for calls, questions first. */
export function toRequests(calls: AgentRunToolCallRow[]): HitlRequest[] {
  const approvals = calls.filter((call) => !isQuestion(call));
  return [...calls.filter(isQuestion).map(questionRequest), ...(approvals.length > 0 ? [approvalRequest(approvals)] : [])];
}

/** The calls a person was asked to answer or approve and hasn't yet. */
export function callsAwaitingInput(db: DbClient, delegationId: number): AgentRunToolCallRow[] {
  const turnIds = db.select({ id: agentRunMessages.id }).from(agentRunMessages).where(eq(agentRunMessages.delegationId, delegationId));
  return db
    .select()
    .from(agentRunToolCalls)
    .where(and(inArray(agentRunToolCalls.messageId, turnIds), isNotNull(agentRunToolCalls.inputRequestedAt), isNull(agentRunToolCalls.decidedAt)))
    .orderBy(asc(agentRunToolCalls.id))
    .all();
}

/** What the model said in the turn that made a call; null if nothing. */
export function explanationOf(db: DbClient, call: AgentRunToolCallRow): string | null {
  const turn = db.select({ message: agentRunMessages.message }).from(agentRunMessages).where(eq(agentRunMessages.id, call.messageId)).get();
  return turn ? turnText(turn.message as ChatCompletionAssistantMessageParam) : null;
}
