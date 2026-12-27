export type SeverityLevel = "critical" | "warning" | "other"

export function severityLevel(severity: string): SeverityLevel {
  const level = severity.toLowerCase()
  return level === "critical" || level === "warning" ? level : "other"
}

/** The severity as a word to start a line with. */
export function severityName(severity: string): string {
  return severity ? severity.charAt(0).toUpperCase() + severity.slice(1) : "No severity"
}

/** The colour of an alert's severity: one of the few things that have one. */
export function severityTextClass(severity: string): string {
  return { critical: "text-critical", warning: "text-warning", other: "text-muted-foreground" }[severityLevel(severity)]
}
