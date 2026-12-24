import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import { reportFields } from "../delegate/report.js";
import type { OutcomeReport } from "../delegate/queries.js";

export const REPORT_TOOL_NAME = "report_outcome";

const reportSchema = z.object(reportFields);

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
