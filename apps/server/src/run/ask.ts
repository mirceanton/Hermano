import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import { escapeDeceptiveProse, type HitlQuestion } from "@hermano/shared";

export const ASK_TOOL_NAME = "ask_user";

const askSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z.string().trim().min(1).describe("The question, with the context needed to answer it."),
        choices: z
          .array(z.string().trim().min(1))
          .optional()
          .describe("The possible answers. Only these can be picked then, so leave it out for an answer in free text, or include a choice for none of them."),
        multiple: z.boolean().optional().describe("Whether several choices may be picked."),
      }),
    )
    .min(1),
});

/** The built-in tool a model asks a person with. */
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
      choices: [...new Set(choices)],
      multiple: multiple && choices.length > 0,
    })),
  };
}

/** The answers as shown in the conversation, one line per question. Choices are the model's words, so they are escaped as they were when picked. */
export function answersText(questions: HitlQuestion[], answers: string[][]): string {
  return answers.map((picks, i) => (questions[i]!.choices.length > 0 ? picks.map(escapeDeceptiveProse) : picks).join(", ")).join("\n");
}

/** What the model is told: each question with its answer, a list where several could be picked. */
export function answersResult(questions: HitlQuestion[], answers: string[][]): string {
  return JSON.stringify({ answers: questions.map(({ question, multiple }, i) => ({ question, answer: multiple ? answers[i] : answers[i]![0] })) });
}
