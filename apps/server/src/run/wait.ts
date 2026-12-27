import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";

export const WAIT_TOOL_NAME = "wait";

/** As long as any other call may take. */
const MAX_SECONDS = 300;
const MAX_REASON_LENGTH = 200;

const waitSchema = z.object({
  seconds: z.int().min(1).max(MAX_SECONDS).describe("How long to wait, in whole seconds."),
  reason: z.string().trim().min(1).max(MAX_REASON_LENGTH).describe("What you are waiting for, in a few words."),
});

/** The built-in tool a model lets time pass with, instead of spending turns on checking again and again. */
export const WAIT_TOOL: ChatCompletionFunctionTool = {
  type: "function",
  function: {
    name: WAIT_TOOL_NAME,
    description: `Wait for something that is in progress, then check it again. You can wait as often as you need, but only once per turn and for at most ${MAX_SECONDS} seconds at a time. It counts towards the time your run may take.`,
    parameters: z.toJSONSchema(waitSchema, { target: "draft-7" }),
  },
};

/** Checks the arguments of a wait call; an error is worded for the model to correct. */
export function parseWait(args: Record<string, unknown>): { seconds: number } | { error: string } {
  const parsed = waitSchema.safeParse(args);
  if (!parsed.success) return { error: `the wait was not accepted:\n${z.prettifyError(parsed.error)}` };
  return { seconds: parsed.data.seconds };
}

export const waitResult = (seconds: number) => `Waited ${seconds} s. Check the current state now.`;
