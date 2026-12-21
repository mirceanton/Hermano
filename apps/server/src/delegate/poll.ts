import { TaskNotFoundError } from "@a2a-js/sdk/errors";
import { isTerminalState, type A2aClientLike, type A2aTaskSnapshot } from "../a2a/client.js";
import type { DelegationOutcome } from "@hermano/shared";

export class PollTimeoutError extends Error {
  constructor(message = "gave up waiting for the agent's task to finish") {
    super(message);
    this.name = "PollTimeoutError";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Calls GetTask every pollIntervalMs until the task reaches a terminal A2A
 * state or the deadline passes (PollTimeoutError). The deadline is asked for on
 * every tick, since it moves while the task waits for a human. A failed GetTask — a network
 * blip — is just retried on the next tick until the deadline. An agent that
 * says it doesn't know the task (TaskNotFoundError) can't recover it, so that
 * is rethrown straight away rather than waited out. Interrupted states (input/auth required) and unrecognised
 * ones count as "still running", failing open toward waiting. Every
 * snapshot is handed to onSnapshot, which is how the conversation gets stored.
 */
export async function pollTask(
  client: A2aClientLike,
  taskId: string,
  opts: { pollIntervalMs: number; deadlineAt: () => number; onSnapshot?: (snapshot: A2aTaskSnapshot) => void },
): Promise<A2aTaskSnapshot> {
  for (;;) {
    if (Date.now() > opts.deadlineAt()) {
      throw new PollTimeoutError();
    }

    try {
      const snapshot = await client.getTask(taskId);
      opts.onSnapshot?.(snapshot);
      if (isTerminalState(snapshot.state)) return snapshot;
    } catch (err) {
      if (err instanceof TaskNotFoundError) throw err;
      console.warn(`delegate: polling task ${taskId} failed, will retry`, err);
    }

    await sleep(opts.pollIntervalMs);
  }
}

/**
 * The outcome Hermano records for a task that ended without the agent
 * reporting one, with the agent's last message as the summary.
 */
export function outcomeOfTask(snapshot: A2aTaskSnapshot): { outcome: DelegationOutcome; summary: string } {
  switch (snapshot.state) {
    case "failed":
      return { outcome: "failed", summary: snapshot.lastMessage || "the agent's task failed" };
    case "rejected":
      return { outcome: "failed", summary: snapshot.lastMessage || "the agent rejected the task" };
    case "canceled":
      return { outcome: "cancelled", summary: snapshot.lastMessage || "the agent's task was canceled" };
    default:
      return { outcome: "unreported", summary: snapshot.lastMessage || "the agent finished without reporting an outcome" };
  }
}
