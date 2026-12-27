export const MS_PER_MINUTE = 60_000
export const MS_PER_HOUR = 3_600_000

/** Milliseconds as a number in a larger unit, for a form field. Rounded if it has many digits, so that reading it back may give another number. */
export function msToUnit(ms: number, msPerUnit: number): string {
  return (ms / msPerUnit).toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: 6 })
}

/** A typed number in a larger unit as whole milliseconds. Undefined if it isn't a positive decimal number. */
export function unitToMs(text: string, msPerUnit: number): number | undefined {
  if (!/^(\d+\.?\d*|\.\d+)$/.test(text.trim())) return undefined
  const ms = Math.round(Number(text) * msPerUnit)
  return ms > 0 && Number.isSafeInteger(ms) ? ms : undefined
}
