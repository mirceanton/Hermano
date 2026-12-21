import type { LabelMap } from "@hermano/shared";
import type { AlertRow } from "../db/schema.js";

/**
 * The built-in message template: what the Settings page starts from and what
 * "reset" restores. Mustache-style and logic-free — only `{{variable}}`
 * substitution, see TEMPLATE_VARIABLES for what's available.
 */
export const DEFAULT_MESSAGE_TEMPLATE = [
  "Alert: {{alertName}}",
  "Severity: {{severity}}",
  "Fingerprint: {{fingerprint}}",
  "Times fired: {{timesFired}}",
  "First fired: {{startsAt}}",
  "Generator URL: {{generatorUrl}}",
  "Dashboard: {{dashboardUrl}}",
  "Labels: {{labels}}",
  "Annotations: {{annotations}}",
  "",
].join("\n");

/** The documented template variables (also listed in the README and shown in the template editors). */
export const TEMPLATE_VARIABLES: ReadonlyArray<{ name: string; description: string }> = [
  { name: "alertName", description: "The alert's name" },
  { name: "severity", description: "The alert's severity label" },
  { name: "fingerprint", description: "Alertmanager's fingerprint for the alert" },
  { name: "status", description: "firing or resolved" },
  { name: "timesFired", description: "How many times the alert has fired" },
  { name: "startsAt", description: "When the alert first fired (ISO 8601)" },
  { name: "generatorUrl", description: "Link to the alert's source (e.g. Prometheus)" },
  { name: "labels", description: "All labels as key=value pairs" },
  { name: "annotations", description: "All annotations as key=value pairs" },
  { name: "labels.<name>", description: "A single label's value, e.g. labels.namespace" },
  { name: "annotations.<name>", description: "A single annotation's value, e.g. annotations.summary" },
  { name: "ruleName", description: "The name of the matching delegation rule (manual for manual delegations)" },
  { name: "dashboardUrl", description: "Link to the alert in the Hermano dashboard" },
];

export interface TemplateContext {
  timesFired: number;
  ruleName: string;
  /** The externally-reachable origin of the dashboard, without a trailing slash. */
  publicUrl: string;
}

/** The values a template can reference, keyed by variable name. */
export function templateVariables(alert: AlertRow, ctx: TemplateContext): Record<string, string> {
  const vars: Record<string, string> = {
    alertName: alert.alertName,
    severity: alert.severity,
    fingerprint: alert.fingerprint,
    status: alert.resolvedAt ? "resolved" : "firing",
    timesFired: String(ctx.timesFired),
    startsAt: alert.startsAt.toISOString(),
    generatorUrl: alert.generatorUrl,
    labels: formatLabelMap(alert.labels),
    annotations: formatLabelMap(alert.annotations),
    ruleName: ctx.ruleName,
    dashboardUrl: `${ctx.publicUrl}/alerts/${alert.id}`,
  };
  for (const [k, v] of Object.entries(alert.labels)) vars[`labels.${k}`] = v;
  for (const [k, v] of Object.entries(alert.annotations)) vars[`annotations.${k}`] = v;
  return vars;
}

/**
 * Substitutes `{{name}}` references. A reference to an unknown variable
 * renders as empty rather than failing, so a typo in a template never breaks
 * dispatch. Anything that isn't a well-formed reference is left as is.
 */
export function renderMessageTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (_, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? vars[name]! : "",
  );
}

/** The template a delegation uses: the rule's override, else the default from Settings, else the built-in. Blank counts as unset. */
export function effectiveMessageTemplate(ruleTemplate: string | null | undefined, defaultTemplate: string | null | undefined): string {
  if (ruleTemplate?.trim()) return ruleTemplate;
  if (defaultTemplate?.trim()) return defaultTemplate;
  return DEFAULT_MESSAGE_TEMPLATE;
}

function formatLabelMap(m: LabelMap): string {
  const keys = Object.keys(m).sort();
  if (keys.length === 0) return "(none)";
  return keys.map((k) => `${k}=${m[k]}`).join(", ");
}
