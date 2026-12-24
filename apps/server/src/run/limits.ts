import type { RunLimits } from "../config.js";

/** Names the limits that a run has reached, e.g. "50 turns", or returns null. Tokens that the gateway didn't report can't count: with none reported at all (null), only turns are limited. */
export function reachedLimits(turns: number, tokens: number | null, { maxTurns, maxTokens }: RunLimits): string | null {
  const reached = [
    ...(turns >= maxTurns ? [`${maxTurns.toLocaleString("en-US")} ${maxTurns === 1 ? "turn" : "turns"}`] : []),
    ...(tokens != null && tokens >= maxTokens ? [`${maxTokens.toLocaleString("en-US")} ${maxTokens === 1 ? "token" : "tokens"}`] : []),
  ];
  return reached.length > 0 ? reached.join(" and ") : null;
}
