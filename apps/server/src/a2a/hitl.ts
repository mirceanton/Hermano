import type { HitlDecision, HitlQuestion, HitlRequestPart, HitlSignIn, HitlTool } from "@hermano/shared";

/** Kagent's human-in-the-loop extension: both the value to send in `A2A-Extensions` and the key its payloads sit under in message metadata. */
export const HITL_EXTENSION_URI = "https://kagent.dev/extensions/hitl/v1";
export const HITL_EXTENSION_HEADER = "A2A-Extensions";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Whether a link is safe to show as one: https, or http on a loopback host,
 * with a host and no user info (which would let it read as another host).
 * Mirrors Kagent's own check.
 */
export function isSafeSignInUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hostname === "" || url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname));
}

function readSignIn(value: unknown): HitlSignIn | undefined {
  if (!isObject(value) || typeof value.url !== "string" || !isSafeSignInUrl(value.url)) return undefined;
  const message = str(value.message);
  return { server: str(value.server), ...(message ? { message } : {}), url: value.url };
}

function readTools(value: unknown): HitlTool[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).map((entry) => {
    const signIn = readSignIn(entry.url_elicitation);
    return { id: str(entry.id), name: str(entry.name), args: entry.args ?? {}, ...(signIn ? { signIn } : {}) };
  });
}

function readQuestions(value: unknown): HitlQuestion[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).map((entry) => ({
    question: str(entry.question),
    choices: Array.isArray(entry.choices) ? entry.choices.filter((choice): choice is string => typeof choice === "string") : [],
    multiple: entry.multiple === true,
  }));
}

/**
 * The request an agent's status message carries, if it carries one Hermano
 * understands. Like the agent, Hermano only honours the payload when the
 * message declares the extension. Anything else — an unknown request type, a
 * request that couldn't be answered (no ID, no tools, an unsafe link) — is
 * left to the generic text-reply flow.
 */
export function readHitlRequest(metadata: unknown, extensions: readonly string[]): HitlRequestPart | undefined {
  if (!extensions.includes(HITL_EXTENSION_URI) || !isObject(metadata)) return undefined;
  const payload = metadata[HITL_EXTENSION_URI];
  if (!isObject(payload)) return undefined;
  const id = str(payload.id);
  const nested = isObject(payload.nested) ? payload.nested : undefined;
  const askedBy = str(nested?.subagent_name);
  const asker = askedBy ? { askedBy } : {};

  switch (payload.type) {
    case "tool_approval_request": {
      // A nested request is a child agent's: those are the tools the person decides on.
      const tools = readTools(nested?.tools ?? payload.tools);
      if (tools.length === 0 || tools.some((tool) => tool.id === "")) return undefined;
      const hint = str(payload.hint);
      return { type: "approval_request", tools, ...(hint ? { hint } : {}), ...asker };
    }
    case "ask_user_request": {
      const questions = readQuestions(payload.questions);
      return id && questions.length > 0 ? { type: "question_request", id, questions, ...asker } : undefined;
    }
    case "url_elicitation_request": {
      const signIn = readSignIn(payload);
      return id && signIn ? { type: "sign_in_request", id, ...signIn } : undefined;
    }
    default:
      return undefined;
  }
}

/** Thrown when a decision doesn't answer the request completely, so it never reaches the agent. */
export class InvalidDecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidDecisionError";
  }
}

/** What goes on the wire for a decision: the extension's structured payload, and the prose that sits beside it (and shows in the conversation). */
export interface HitlResponse {
  payload: Json;
  text: string;
}

/**
 * Checks that a decision completely answers a request and turns it into the
 * extension's response format: every tool decided exactly once, every question
 * answered (one pick unless it takes several), a sign-in continued or declined.
 */
export function buildHitlResponse(request: HitlRequestPart, decision: HitlDecision): HitlResponse {
  if (request.type === "approval_request" && decision.type === "tool_approval") {
    const wanted = new Set(request.tools.map((tool) => tool.id));
    for (const { id, approved, reason } of decision.decisions) {
      if (!wanted.delete(id)) throw new InvalidDecisionError(`tool ${id} is unknown or decided twice`);
      if (approved && reason) throw new InvalidDecisionError(`approved tool ${id} can't have a rejection reason`);
    }
    if (wanted.size > 0) throw new InvalidDecisionError("every tool call must be approved or rejected");
    const names = new Map(request.tools.map((tool) => [tool.id, tool.name]));
    return {
      payload: {
        type: "tool_approval_response",
        approvals: decision.decisions.map(({ id, approved, reason }) => ({ id, approved, ...(!approved && reason ? { rejection_reason: reason } : {}) })),
      },
      text: decision.decisions
        .map(({ id, approved, reason }) => `${approved ? "Approved" : "Rejected"}: ${names.get(id)}${!approved && reason ? `\nReason: ${reason}` : ""}`)
        .join("\n"),
    };
  }

  if (request.type === "question_request" && decision.type === "ask_user") {
    if (decision.id !== undefined && decision.id !== request.id) throw new InvalidDecisionError("the agent isn't waiting for an answer to that question anymore");
    if (decision.answers.length !== request.questions.length) throw new InvalidDecisionError("every question must be answered");
    decision.answers.forEach((answer, index) => {
      if (answer.length === 0 || answer.some((pick) => pick.trim() === "")) throw new InvalidDecisionError(`question ${index + 1} has no answer`);
      if (!request.questions[index]!.multiple && answer.length !== 1) throw new InvalidDecisionError(`question ${index + 1} takes a single answer`);
    });
    return {
      payload: { type: "ask_user_response", id: request.id, answers: decision.answers.map((answer) => ({ answer })) },
      text: decision.answers.map((answer) => answer.join(", ")).join("\n"),
    };
  }

  if (request.type === "sign_in_request" && decision.type === "sign_in") {
    const accepted = decision.action === "continue";
    return {
      payload: { type: "url_elicitation_response", id: request.id, action: accepted ? "accept" : "decline" },
      text: accepted ? `Finished at the link from ${request.server}` : `Did not complete the link from ${request.server}`,
    };
  }

  throw new InvalidDecisionError("the decision doesn't match what the agent asked");
}
