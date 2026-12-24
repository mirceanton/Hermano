import { backoffDelay, sleep } from "../lib/backoff.js";
import { LlmError, type LlmRequest, type LlmTurn } from "./llm.js";
import { setLiveTurn } from "./live.js";
import type { RunContext } from "./loop.js";
import { getNoteTime, saveNote } from "./store.js";

/** The longest pause between two attempts, unless the gateway asks for more. */
const MAX_DELAY_MS = 60_000;
/** How long an outage has to last before the conversation mentions it. */
export const OUTAGE_NOTE_AFTER_MS = 60_000;

const minutes = (ms: number) => {
  const count = Math.max(Math.round(ms / 60_000), 1);
  return `${count} minute${count === 1 ? "" : "s"}`;
};

/**
 * Requests the next turn, trying again for as long as the run may take when the
 * failure is one that can pass: waiting is better than giving up on an alert because the
 * gateway has a problem too. Any other LlmError is thrown right away, as is the signal's reason
 * whenever that aborts. `turns` is how many the run has had; a failed attempt is none, and isn't stored.
 */
export async function requestTurn({ db, delegationId, llm, signal, onProblem }: RunContext, request: LlmRequest, turns: number): Promise<LlmTurn> {
  // An outage that was noted before a restart isn't over until there is an answer.
  let failingSince = getNoteTime(db, delegationId, `llm-failing:${turns}`);
  let noted = failingSince !== null;
  const answered = () => {
    onProblem(null);
    if (noted) saveNote(db, delegationId, `llm-answered:${turns}`, `The LLM gateway answered again after ${minutes(Date.now() - failingSince!)}.`);
  };
  for (let attempt = 1; ; attempt++) {
    let error: LlmError;
    try {
      const turn = await llm.complete(request, signal, (read) => setLiveTurn(delegationId, read));
      signal.throwIfAborted();
      answered();
      return turn;
    } catch (err) {
      signal.throwIfAborted();
      if (!(err instanceof LlmError)) throw err;
      if (!err.retryable) {
        // A refusal is an answer too, and one that is too long is followed by a shorter request.
        answered();
        throw err;
      }
      error = err;
    } finally {
      // A complete turn is stored right away, before anyone gets to see that it isn't live anymore.
      setLiveTurn(delegationId, null);
    }
    onProblem(error.message);
    const now = Date.now();
    failingSince ??= now;
    const backoff = backoffDelay(attempt, MAX_DELAY_MS);
    // Never earlier than asked, and not at the same moment as every other client that was told the same.
    const delay = error.retryAfterMs === null ? backoff : Math.max(backoff, error.retryAfterMs + backoffDelay(1, MAX_DELAY_MS));
    console.warn(`delegate: delegation ${delegationId} asks the LLM again in ${Math.round(delay / 1000)}s: ${error.message}`);
    if (!noted && now + delay - failingSince >= OUTAGE_NOTE_AFTER_MS) {
      noted = true;
      // Once per turn, even if a restart comes in between.
      saveNote(db, delegationId, `llm-failing:${turns}`, `The agent is waiting for the LLM gateway. Hermano keeps trying until the run times out. Error: ${error.message}`);
    }
    await sleep(delay, signal);
  }
}
