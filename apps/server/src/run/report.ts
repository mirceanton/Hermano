import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import type { BuiltinTool } from "./builtins.js";
import { isValidQuestion } from "./requests.js";

const reportSchema = z.object({
  outcome: z
    .enum(["resolved", "mitigated", "no_action_needed", "needs_human", "failed"])
    .describe(
      "How it went: resolved (fixed), mitigated (impact reduced, not fixed), no_action_needed (nothing to do), needs_human (a person must take over), failed (could not fix it).",
    ),
  summary: z.string().min(1).describe("What you found and did, in Markdown."),
  root_cause: z.string().optional().describe("The root cause, if you found it."),
  actions_taken: z.array(z.string()).optional().describe("The actions you took, one entry each."),
  follow_up: z.string().optional().describe("Anything a human should still follow up on."),
});

export const REPORT_TOOL: ChatCompletionFunctionTool = {
  type: "function",
  function: {
    name: "report_outcome",
    description: "Report the outcome of the alert and end the run. Call it once, when you are done or have decided you cannot finish.",
    parameters: z.toJSONSchema(reportSchema, { target: "draft-7" }),
  },
};

/** The built-in tool a model ends its run with. A report that isn't accepted is returned to the model, and the run goes on. */
export const reportOutcome: BuiltinTool = {
  definition: REPORT_TOOL,
  endsRun: true,
  access(args, turn) {
    // The report was written without knowing the answer, which the model would never get to see.
    if (turn.some(isValidQuestion)) return { refused: "the outcome was not recorded: you asked a question in the same turn; read the answer first, then report" };
    const parsed = reportSchema.safeParse(args);
    if (!parsed.success) return { refused: `the report was not accepted:\n${z.prettifyError(parsed.error)}` };
    const { outcome, summary, root_cause, actions_taken, follow_up } = parsed.data;
    return { report: { outcome, summary, rootCause: root_cause, actionsTaken: actions_taken, followUp: follow_up } };
  },
};
