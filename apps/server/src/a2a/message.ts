/**
 * The fixed footer appended after every message body: it carries the
 * delegation's token and tells the agent how to report its outcome. Nothing
 * a template renders can change or remove it.
 */
export function reportFooter(delegationToken: string): string {
  return [
    "---",
    "When you are done, call the `report_outcome` tool on Hermano's MCP server exactly once, with:",
    `- delegation_token: ${delegationToken}`,
    "- outcome: one of resolved, mitigated, no_action_needed, needs_human, failed",
    "- summary: what you found and did (Markdown)",
    "- optionally root_cause, actions_taken (a list) and follow_up",
    "",
  ].join("\n");
}

/** The complete message sent for a delegation: the body, then the fixed footer. */
export function withReportFooter(body: string, delegationToken: string): string {
  return `${body.replace(/\s+$/, "")}\n\n${reportFooter(delegationToken)}`;
}
