import { z } from "zod";

const AGENT_OUTCOMES = ["resolved", "mitigated", "no_action_needed", "needs_human", "failed"] as const;

/** The fields of an outcome report, however the agent delivers it. */
export const reportFields = {
  outcome: z
    .enum(AGENT_OUTCOMES)
    .describe(
      "How it went: resolved (fixed), mitigated (impact reduced, not fixed), no_action_needed (nothing to do), needs_human (a person must take over), failed (could not fix it).",
    ),
  summary: z.string().min(1).describe("What you found and did, in Markdown."),
  root_cause: z.string().optional().describe("The root cause, if you found it."),
  actions_taken: z.array(z.string()).optional().describe("The actions you took, one entry each."),
  follow_up: z.string().optional().describe("Anything a human should still follow up on."),
};
