import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DelegationRow } from "../db/schema.js";
import type { DbClient } from "../db/client.js";
import { recordAgentReport, ReportRejectedError } from "../delegate/queries.js";
import { reportFields } from "../delegate/report.js";

const reportOutcomeInput = {
  delegation_token: z.string().min(1).describe("The delegation token from the footer of the message you were sent."),
  ...reportFields,
};

/**
 * Builds Hermano's MCP server, which offers a single tool, `report_outcome`.
 * `onReport` runs after a report has been recorded (e.g. to send a Pushover
 * notification); its failures never reach the agent.
 */
export function createMcpServer(db: DbClient, onReport: (delegation: DelegationRow) => void): McpServer {
  const server = new McpServer({ name: "hermano", version: "1.0.0" });

  server.registerTool(
    "report_outcome",
    {
      description:
        "Report the outcome of the alert you were delegated. Call it once, when you are done (or have decided you cannot finish). The first report wins: later calls are rejected.",
      inputSchema: reportOutcomeInput,
    },
    (args) => {
      try {
        const delegation = recordAgentReport(db, args.delegation_token, {
          outcome: args.outcome,
          summary: args.summary,
          rootCause: args.root_cause,
          actionsTaken: args.actions_taken,
          followUp: args.follow_up,
        });
        try {
          onReport(delegation);
        } catch (err) {
          console.error("mcp: reacting to a recorded report failed", err);
        }
        return { content: [{ type: "text" as const, text: "Outcome recorded. Thank you." }] };
      } catch (err) {
        if (err instanceof ReportRejectedError) {
          return { isError: true, content: [{ type: "text" as const, text: err.message }] };
        }
        throw err;
      }
    },
  );

  return server;
}
