import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import { sleep } from "../lib/backoff.js";
import type { BuiltinTool } from "./builtins.js";
import { INTERRUPTED_WAIT_RESULT } from "./prompt.js";

const WAIT_TOOL_NAME = "wait";

/** As long as any other call may take. */
const MAX_SECONDS = 300;
const MAX_REASON_LENGTH = 200;

const waitSchema = z.object({
  seconds: z.int().min(1).max(MAX_SECONDS).describe("How long to wait, in whole seconds."),
  reason: z.string().trim().min(1).max(MAX_REASON_LENGTH).describe("What you are waiting for, in a few words."),
});

export const WAIT_TOOL: ChatCompletionFunctionTool = {
  type: "function",
  function: {
    name: WAIT_TOOL_NAME,
    description: `Wait for something that is in progress, then check it again. You can wait as often as you need, but only once per turn and for at most ${MAX_SECONDS} seconds at a time. It counts towards the time your run may take.`,
    parameters: z.toJSONSchema(waitSchema, { target: "draft-7" }),
  },
};

/** The built-in tool a model lets time pass with, instead of spending turns on checking again and again. Only the first valid wait of a turn counts. */
export const wait: BuiltinTool = {
  definition: WAIT_TOOL,
  interruptedResult: INTERRUPTED_WAIT_RESULT,
  passesTime: true,
  access(args, turn) {
    const parsed = waitSchema.safeParse(args);
    if (!parsed.success) return { refused: `the wait was not accepted:\n${z.prettifyError(parsed.error)}` };
    if (turn.some((call) => call.name === WAIT_TOOL_NAME && call.startedAt)) return { refused: "you already waited in this turn, so this wait was skipped; check the current state, then wait again if you need to" };
    const { seconds } = parsed.data;
    return {
      needsApproval: false,
      async call(signal) {
        await sleep(seconds * 1000, signal);
        return `Waited ${seconds} s. Check the current state now.`;
      },
    };
  },
};
