import type { LabelMap } from "@hermano/shared";
import type { AlertRow } from "../db/schema.js";

/** Renders the per-alert facts sent to the agent as the delegation's single A2A message. */
export function buildAlertMessage(alert: AlertRow, timesFired: number): string {
  const lines: string[] = [];
  lines.push(`Alert: ${alert.alertName}`);
  lines.push(`Severity: ${alert.severity}`);
  lines.push(`Fingerprint: ${alert.fingerprint}`);
  lines.push(`Times fired: ${timesFired}`);
  if (alert.startsAt) {
    lines.push(`First fired: ${alert.startsAt.toISOString()}`);
  }
  if (alert.generatorUrl) {
    lines.push(`Generator URL: ${alert.generatorUrl}`);
  }
  lines.push(`Labels: ${formatLabelMap(alert.labels)}`);
  lines.push(`Annotations: ${formatLabelMap(alert.annotations)}`);
  return lines.join("\n") + "\n";
}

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

function formatLabelMap(m: LabelMap): string {
  const keys = Object.keys(m).sort();
  if (keys.length === 0) return "(none)";
  return keys.map((k) => `${k}=${m[k]}`).join(", ");
}
