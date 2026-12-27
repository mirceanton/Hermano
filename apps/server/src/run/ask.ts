import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import { escapeDeceptiveProse, type HitlQuestion } from "@hermano/shared";
import type { BuiltinTool } from "./builtins.js";

export const ASK_TOOL_NAME = "ask_user";

const MAX_QUESTIONS = 10;
const MAX_QUESTION_LENGTH = 2000;
const MAX_CHOICES = 20;
const MAX_CHOICE_LENGTH = 200;

/** Leaves out choices that a person couldn't tell from an earlier one. */
function distinctChoices(choices: string[]): string[] {
  // Differences that escapeDeceptiveProse() leaves in, as they are part of ordinary text, but that may not show.
  const look = (choice: string) => escapeDeceptiveProse(choice).replace(/[\t\p{Zs}]/gu, " ").replace(/\u200C|\u200D|\uFE0E|\uFE0F/g, "").normalize("NFC");
  const seen = new Set<string>();
  return choices.filter((choice) => seen.size < seen.add(look(choice)).size);
}

const askSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z.string().trim().min(1).max(MAX_QUESTION_LENGTH).describe("The question, with the context needed to answer it."),
        choices: z
          .array(z.string().trim().min(1).max(MAX_CHOICE_LENGTH))
          .max(MAX_CHOICES)
          .refine((choices) => choices.length === 0 || distinctChoices(choices).length > 1, "give at least two different choices, or none for an answer in free text")
          .optional()
          .describe("The possible answers, at least two. Only these can be picked then, so leave it out for an answer in free text, or include a choice for none of them."),
        multiple: z.boolean().optional().describe("Whether several choices may be picked."),
      }),
    )
    .min(1)
    .max(MAX_QUESTIONS),
});

export const ASK_TOOL: ChatCompletionFunctionTool = {
  type: "function",
  function: {
    name: ASK_TOOL_NAME,
    description: "Ask a person for information or a decision you need to continue. Your run waits, possibly for hours, until every question is answered.",
    parameters: z.toJSONSchema(askSchema, { target: "draft-7" }),
  },
};

/** Checks the arguments of an ask_user call; an error is worded for the model to correct. */
export function parseQuestions(args: Record<string, unknown>): { questions: HitlQuestion[] } | { error: string } {
  const parsed = askSchema.safeParse(args);
  if (!parsed.success) return { error: `the questions were not accepted:\n${z.prettifyError(parsed.error)}` };
  return {
    questions: parsed.data.questions.map(({ question, choices = [], multiple = false }) => ({
      question,
      choices: distinctChoices(choices),
      multiple: multiple && choices.length > 0,
    })),
  };
}

/** The built-in tool a model asks a person with. A valid question gets its result from them (see saveAnswers); one that isn't is returned to the model, without bothering anyone. */
export const askUser: BuiltinTool = {
  definition: ASK_TOOL,
  access(args) {
    const parsed = parseQuestions(args);
    return "error" in parsed ? { refused: parsed.error } : parsed;
  },
};

/** What the model is told: each question with its answer, a list where several could be picked. */
export function answersResult(questions: HitlQuestion[], answers: string[][]): string {
  return JSON.stringify({ answers: questions.map(({ question, multiple }, i) => ({ question, answer: multiple ? answers[i] : answers[i]![0] })) });
}
