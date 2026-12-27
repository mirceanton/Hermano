/** The page a list request asks for: the first one unless it names another. */
export function parsePage(value: string | undefined): number {
  return Math.max(1, Number.parseInt(value ?? "1", 10) || 1);
}

/** A text filter of a list request; undefined, so no filter, when it is blank or, being given more than once, not a text. */
export function parseTextFilter(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}
