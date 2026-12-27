export type LabelMap = Record<string, string>;

/**
 * Reports whether labels satisfies every key/value pair in matchers (logical
 * AND, exact string equality, no wildcards/regex). An empty matcher set never
 * matches — a rule with no matchers configured is inert, not a catch-all.
 */
export function matchesLabels(labels: LabelMap, matchers: LabelMap): boolean {
  const keys = Object.keys(matchers);
  if (keys.length === 0) return false;
  return keys.every((key) => labels[key] === matchers[key]);
}

/**
 * Returns the one of the given rules that best matches labels, or null if none do.
 * When several match, the most specific one (most matchers) wins and ties go to the
 * oldest rule, so a narrow rule overrides a broad one no matter which was created first.
 * The result is therefore independent of the order the rules arrive in.
 */
export function matchRule<T extends { id: number; matchers: LabelMap }>(labels: LabelMap, rules: readonly T[]): T | null {
  const specificity = (rule: T) => Object.keys(rule.matchers).length;
  const ranked = [...rules].sort((a, b) => specificity(b) - specificity(a) || a.id - b.id);
  return ranked.find((rule) => matchesLabels(labels, rule.matchers)) ?? null;
}

/** Reports whether two matcher sets are identical (same keys, same values) — used to reject duplicate rules. */
export function labelMapsEqual(a: LabelMap, b: LabelMap): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => a[key] === b[key]);
}
