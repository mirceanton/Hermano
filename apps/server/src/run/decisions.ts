import type { HitlQuestion, HitlToolDecision } from "@hermano/shared";
import type { AgentRunToolCallRow } from "../db/schema.js";

/** Thrown when a decision doesn't answer the request completely, before anything is stored. */
export class InvalidDecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidDecisionError";
  }
}

/** Throws an InvalidDecisionError unless every call is decided exactly once, with a reason only for a rejection. */
export function checkDecisions(calls: AgentRunToolCallRow[], decisions: HitlToolDecision[]): void {
  const wanted = new Set(calls.map((call) => String(call.id)));
  for (const { id, approved, reason } of decisions) {
    if (!wanted.delete(id)) throw new InvalidDecisionError(`tool ${id} is unknown or decided twice`);
    if (approved && reason) throw new InvalidDecisionError(`approved tool ${id} can't have a rejection reason`);
  }
  if (wanted.size > 0) throw new InvalidDecisionError("every tool call must be approved or rejected");
}

/** Throws an InvalidDecisionError unless every question is answered, once unless it takes several answers, with its own choices if it has any. */
export function checkAnswers(questions: HitlQuestion[], answers: string[][]): void {
  if (answers.length !== questions.length) throw new InvalidDecisionError("every question must be answered");
  questions.forEach(({ choices, multiple }, i) => {
    const picks = answers[i]!;
    if (picks.length === 0 || picks.some((pick) => pick.trim() === "")) throw new InvalidDecisionError(`question ${i + 1} has no answer`);
    if (!multiple && picks.length !== 1) throw new InvalidDecisionError(`question ${i + 1} takes a single answer`);
    if (choices.length > 0 && picks.some((pick) => !choices.includes(pick))) throw new InvalidDecisionError(`question ${i + 1} has an answer that isn't one of its choices`);
    if (new Set(picks).size < picks.length) throw new InvalidDecisionError(`question ${i + 1} has the same answer twice`);
  });
}
