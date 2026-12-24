import { escapeDeceptive, escapeDeceptiveProse, type HitlQuestion, type HitlToolDecision } from "@hermano/shared";
import type { AgentRunToolCallRow } from "../db/schema.js";
import { AWAITING_INPUT_MAX_LENGTH } from "../pushover/notify.js";
import { parseArguments } from "./llm.js";
import { isQuestion, questionRequest } from "./requests.js";

/** How much of a call's arguments the record of a decision repeats; the request before it has them in full. */
const DECISION_ARGUMENTS_LENGTH = 200;
/** The same for a question. */
const DECISION_QUESTION_LENGTH = 200;

/** A call on one line, with the arguments as they are parsed for its execution, cut to a length. */
function describeCall(call: AgentRunToolCallRow, maxArgumentsLength: number): string {
  const args = escapeDeceptive(JSON.stringify(parseArguments(call.arguments) ?? call.arguments));
  return `${call.name} ${cut(args, maxArgumentsLength)}`;
}

/** Text of the model on a single line, so that it can't pass for lines of Hermano's own. */
function oneLine(text: string): string {
  return escapeDeceptiveProse(text).replace(/\s*\n\s*/g, " ");
}

function cut(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 1))}…` : text;
}

const QUESTIONS_HEADER = "Questions:";
/** Questions that would be cut to less than this are left out. */
const MIN_QUESTION_LENGTH = 17;
/** What the questions get of the notification however many calls there are to approve. */
const MIN_QUESTIONS_LENGTH = 100;

/** What a person is asked, for the notification: the questions, then what to approve. When it's too long, the names of the tools come first, and the questions and the calls' arguments are cut. */
export function inputQuestion(calls: AgentRunToolCallRow[]): string {
  const approvals = calls.filter((call) => !isQuestion(call));
  const questions = calls
    .filter(isQuestion)
    .flatMap((call) => questionRequest(call).questions)
    .map(({ question, choices }) => oneLine(choices.length > 0 ? `${question} (${choices.join(" / ")})` : question));
  if (questions.length === 0) return approvalQuestion(approvals);
  if (approvals.length === 0) return questionList(questions, AWAITING_INPUT_MAX_LENGTH);

  // Arguments get at most half of what the names leave, and the questions the rest.
  const names = approvals.reduce((length, call) => length + call.name.length + CALL_OVERHEAD, APPROVAL_OVERHEAD);
  const left = AWAITING_INPUT_MAX_LENGTH - 1 - names;
  const args = approvals.reduce((length, call) => length + describeCall(call, Infinity).length - call.name.length, 0);
  const list = questionList(questions, Math.max(MIN_QUESTIONS_LENGTH, left - Math.min(args, Math.floor(left / 2))));
  return `${list}\n${approvalQuestion(approvals, AWAITING_INPUT_MAX_LENGTH - 1 - list.length)}`;
}

/** The questions, one per line. Only the longest are cut, to the same length. */
function questionList(questions: string[], maxLength: number): string {
  const space = maxLength - QUESTIONS_HEADER.length - "\n- and 9999 more".length;
  const shown = questions.slice(0, Math.floor(space / (MIN_QUESTION_LENGTH + "\n- ".length)));
  let left = space - shown.length * "\n- ".length;
  let share = 0;
  [...shown]
    .sort((a, b) => a.length - b.length)
    .forEach(({ length }, i) => {
      share = Math.floor(left / (shown.length - i));
      left -= Math.min(length, share);
    });
  const lines = shown.map((question) => `- ${cut(question, share)}`);
  if (shown.length < questions.length) lines.push(`- and ${questions.length - shown.length} more`);
  return [QUESTIONS_HEADER, ...lines].join("\n");
}

const APPROVAL_HEADER = "Approval needed:";
/** What the list of calls takes up besides the calls. */
const APPROVAL_OVERHEAD = APPROVAL_HEADER.length + "\n- and 9999 more".length;
/** Besides its name and arguments, a call takes up "\n- " and a space; one more is for the "…" of arguments cut to nothing. */
const CALL_OVERHEAD = 5;

/** The calls to approve. Arguments are cut to equal shares of the length, so that they never push out the name of another tool. */
export function approvalQuestion(calls: AgentRunToolCallRow[], maxLength = AWAITING_INPUT_MAX_LENGTH): string {
  let left = maxLength - APPROVAL_OVERHEAD;
  const fitting = calls.findIndex((call) => (left -= call.name.length + CALL_OVERHEAD) < 0);
  const named = fitting === -1 ? calls : calls.slice(0, fitting);
  const share = 1 + (fitting === -1 ? Math.floor(left / calls.length) : 0);
  const lines = named.map((call) => `- ${describeCall(call, share)}`);
  if (named.length < calls.length) lines.push(`- and ${calls.length - named.length} more`);
  return [APPROVAL_HEADER, ...lines].join("\n");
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

/** The answers to questions as shown in the conversation (Markdown), each with its question and numbered if there are several. */
export function answersText(questions: HitlQuestion[], answers: string[][]): string {
  return questions
    .map(({ question }, i) => {
      const number = questions.length > 1 ? `${i + 1}. ` : "";
      return `${number}${codeSpan(cut(oneLine(question), DECISION_QUESTION_LENGTH))} → ${answers[i]!.map((pick) => codeSpan(oneLine(pick))).join(", ")}`;
    })
    .join("\n");
}

/** One line of text as inline code, fenced so that backticks in it can't end the code early. */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  // Markdown drops one space on either side.
  const padding = /^`|`$/.test(text) ? " " : "";
  return `${fence}${padding}${text}${padding}${fence}`;
}
