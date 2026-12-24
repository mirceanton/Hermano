import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import type { OutcomeReport } from "../delegate/queries.js";

export const REPORT_TOOL_NAME = "report_outcome";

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

/** The built-in tool a model ends its run with. */
export const REPORT_TOOL: ChatCompletionFunctionTool = {
  type: "function",
  function: {
    name: REPORT_TOOL_NAME,
    description: "Report the outcome of the alert and end the run. Call it once, when you are done or have decided you cannot finish.",
    parameters: z.toJSONSchema(reportSchema, { target: "draft-7" }),
  },
};

/** Checks the arguments of a report_outcome call; an error is worded for the model to correct. */
export function parseReport(args: Record<string, unknown>): { report: OutcomeReport } | { error: string } {
  const parsed = reportSchema.safeParse(args);
  if (!parsed.success) return { error: `the report was not accepted:\n${z.prettifyError(parsed.error)}` };
  const { outcome, summary, root_cause, actions_taken, follow_up } = parsed.data;
  return { report: { outcome, summary, rootCause: root_cause, actionsTaken: actions_taken, followUp: follow_up } };
}
