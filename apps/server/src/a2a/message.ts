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

function formatLabelMap(m: LabelMap): string {
  const keys = Object.keys(m).sort();
  if (keys.length === 0) return "(none)";
  return keys.map((k) => `${k}=${m[k]}`).join(", ");
}
