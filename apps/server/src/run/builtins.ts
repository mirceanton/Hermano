import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import type { HitlQuestion } from "@hermano/shared";
import type { AgentRunToolCallRow } from "../db/schema.js";
import type { OutcomeReport } from "../delegate/queries.js";
import { askUser } from "./ask.js";
import { parseArguments } from "./llm.js";
import { reportOutcome } from "./report.js";
import { INVALID_ARGUMENTS, type RunTools, type ToolAccess } from "./tools.js";
import { wait } from "./wait.js";

/** What a call comes to if it is executed right now: that of an MCP tool, or a question that only a person can give a result, or a report that ends the run. */
export type CallAccess = ToolAccess | { questions: HitlQuestion[] } | { report: OutcomeReport };

/** A tool of Hermano's own, which every profile has and no policy applies to. */
export interface BuiltinTool {
  definition: ChatCompletionFunctionTool;
  /** Checks a call with these arguments, given all calls of its turn. Has no effect itself. */
  access(args: Record<string, unknown>, turn: AgentRunToolCallRow[]): CallAccess;
  /** The result of a call that a restart interrupted, for a tool that has no effect which could be in doubt. */
  interruptedResult?: string;
  /** The calls after one of this tool wait for those before it, as the run may end with it. */
  endsRun?: true;
  /** What the time is for is usually set off by the calls before it, so a call doesn't overtake those that a person has to decide on. */
  passesTime?: true;
}

/** In the order they are offered. Gateways cache requests by their start, so it should stay the same. */
const BUILTIN_TOOLS: BuiltinTool[] = [reportOutcome, askUser, wait];

export function findBuiltin(name: string): BuiltinTool | undefined {
  return BUILTIN_TOOLS.find((tool) => tool.definition.function.name === name);
}

/** The tools to offer the model. */
export function offeredTools(tools: Pick<RunTools, "definitions">): ChatCompletionFunctionTool[] {
  return [...BUILTIN_TOOLS.map((tool) => tool.definition), ...tools.definitions()];
}

/** What may be done with a call of a turn right now, whichever kind of tool it is of. */
export function accessTo(tools: Pick<RunTools, "access">, call: AgentRunToolCallRow, turn: AgentRunToolCallRow[]): CallAccess {
  const args = parseArguments(call.arguments);
  const builtin = findBuiltin(call.name);
  if (builtin) return args ? builtin.access(args, turn) : { refused: INVALID_ARGUMENTS };
  const access = tools.access(call.name, args);
  // Only built-in tools may go ahead without the secret that a call contained: nothing outside Hermano acts on it.
  if (!("refused" in access) && call.argumentsRedacted) return { refused: "the arguments contained one of Hermano's own credentials, which must not be passed to tools; the tool was not called" };
  return access;
}
