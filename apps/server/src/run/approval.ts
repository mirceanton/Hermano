import { escapeDeceptive, type HitlToolDecision } from "@hermano/shared";
import type { AgentRunToolCallRow } from "../db/schema.js";
import { AWAITING_INPUT_MAX_LENGTH } from "../pushover/notify.js";
import { parseArguments } from "./llm.js";

/** How much of a call's arguments the record of a decision repeats; the request before it has them in full. */
const DECISION_ARGUMENTS_LENGTH = 200;

/** A call on one line, with the arguments as they are parsed for its execution, cut to a length. */
function describeCall(call: AgentRunToolCallRow, maxArgumentsLength: number): string {
  const args = escapeDeceptive(JSON.stringify(parseArguments(call.arguments) ?? call.arguments));
  return `${call.name} ${args.length > maxArgumentsLength ? `${args.slice(0, Math.max(0, maxArgumentsLength - 1))}…` : args}`;
}

/** What a person is asked, for the notification. Arguments are cut to equal shares of its length, so that they never push out the name of another tool. */
export function approvalQuestion(calls: AgentRunToolCallRow[]): string {
  const header = "Approval needed:";
  let left = AWAITING_INPUT_MAX_LENGTH - header.length - "\n- and 9999 more".length;
  // Besides its name and arguments, a call takes up "\n- " and a space; one more is for the "…" of arguments cut to nothing.
  const fitting = calls.findIndex((call) => (left -= call.name.length + 5) < 0);
  const named = fitting === -1 ? calls : calls.slice(0, fitting);
  const share = 1 + (fitting === -1 ? Math.floor(left / calls.length) : 0);
  const lines = named.map((call) => `- ${describeCall(call, share)}`);
  if (named.length < calls.length) lines.push(`- and ${calls.length - named.length} more`);
  return [header, ...lines].join("\n");
}

/** The decisions on calls as shown in the conversation (Markdown), in the order of the calls and numbered if there are several. */
export function decisionText(calls: AgentRunToolCallRow[], decisions: HitlToolDecision[]): string {
  const byId = new Map(decisions.map((decision) => [decision.id, decision]));
  return calls
    .map((call, i) => {
      const { approved, reason } = byId.get(String(call.id))!;
      const number = calls.length > 1 ? `${i + 1}. ` : "";
      return `${number}${approved ? "Approved" : "Rejected"}: ${codeSpan(describeCall(call, DECISION_ARGUMENTS_LENGTH))}${reason ? `\nReason: ${reason}` : ""}`;
    })
    .join("\n");
}

/** Text as inline code, fenced so that backticks in it can't end the code early. */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${text}${fence}`;
}
