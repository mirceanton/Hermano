/**
 * The page a list request asks for: the first one unless it names another. One whose offset would be too large
 * for SQLite becomes the last page whose offset is a safe integer, which is past the end of any list too.
 */
export function parsePage(value: string | undefined, pageSize: number): number {
  const lastPage = Math.floor(Number.MAX_SAFE_INTEGER / pageSize);
  return Math.min(lastPage, Math.max(1, Number.parseInt(value ?? "1", 10) || 1));
}

/** A text filter of a list request; undefined, so no filter, when it is blank or, being given more than once, not a text. */
export function parseTextFilter(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}
