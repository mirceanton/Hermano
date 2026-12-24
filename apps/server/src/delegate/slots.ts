import type { ParallelRunLimit } from "@hermano/shared";
import type { ParallelRunLimits } from "../config.js";
import type { DbClient } from "../db/client.js";
import type { DelegationRow } from "../db/schema.js";
import { markQueued, markSlotAcquired } from "./queries.js";

/**
 * Limits how many runs of the built-in agent are active at once: in total, and of the same rule.
 * A run needs a slot to do anything, and gives it up while it waits for a person.
 *
 * Whenever a slot is free it goes to the oldest delegation waiting that its rule's limit doesn't
 * hold back. Age is when the alert was delegated, whatever the run has done since: one that needs a
 * slot again after an answer takes its old place, ahead of everything delegated later. As only
 * older ones go first, each gets its turn eventually.
 *
 * Who has a slot is only known here, in memory: when Hermano stops, all are free again. That a
 * delegation waits for one is stored with it (queuedSince), since its timeout depends on it.
 */

/** A run that has a slot or waits for one. Those without a rule, i.e. manual delegations, only count towards the global limit. */
interface Run {
  ruleId: number | null;
}

interface WaitingRun extends Run {
  delegation: DelegationRow;
  /** Gives it a slot. */
  start: () => void;
}

class RunSlots {
  private readonly active = new Set<Run>();
  /** Oldest first. Each is held back by a limit: otherwise it would be active. */
  private readonly waiting: WaitingRun[] = [];

  constructor(private readonly limits: ParallelRunLimits) {}

  /** The limit that keeps a run of this rule from being active now, if any. The rule's own comes first: a slot that isn't of the same rule wouldn't help. */
  shortage(ruleId: number | null): ParallelRunLimit | null {
    if (ruleId !== null && [...this.active].filter((run) => run.ruleId === ruleId).length >= this.limits.perRule) return "rule";
    return this.active.size >= this.limits.global ? "global" : null;
  }

  /** Makes a run active that nothing holds back. Returns the function that ends that, of which only the first call counts. */
  activate(run: Run): () => void {
    this.active.add(run);
    return () => {
      if (!this.active.delete(run)) return;
      for (;;) {
        const next = this.waiting.find((candidate) => !this.shortage(candidate.ruleId));
        if (!next) return;
        this.leave(next);
        next.start();
      }
    };
  }

  enqueue(run: WaitingRun): void {
    const { delegatedAt, id } = run.delegation;
    const younger = this.waiting.findIndex(({ delegation }) => delegation.delegatedAt > delegatedAt || (delegation.delegatedAt.getTime() === delegatedAt.getTime() && delegation.id > id));
    this.waiting.splice(younger === -1 ? this.waiting.length : younger, 0, run);
  }

  leave(run: WaitingRun): void {
    const index = this.waiting.indexOf(run);
    if (index !== -1) this.waiting.splice(index, 1);
  }
}

const slotsByDatabase = new WeakMap<DbClient, RunSlots>();

/** The delegation's rule, also if it was deleted since; null for a manual one. */
function ruleIdOf({ ruleSnapshot, ruleId }: DelegationRow): number | null {
  return ruleSnapshot.id ?? ruleId;
}

/**
 * Resolves once the delegation's run has a slot, with the function that gives it up again, which
 * must be called whatever happens. Rejects, without a slot, when `signal` is aborted first.
 */
export async function acquireSlot(db: DbClient, delegation: DelegationRow, limits: ParallelRunLimits, signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted();
  const slots = slotsByDatabase.get(db) ?? new RunSlots(limits);
  slotsByDatabase.set(db, slots);
  const ruleId = ruleIdOf(delegation);

  if (!slots.shortage(ruleId)) {
    markSlotAcquired(db, delegation.id);
    return slots.activate({ ruleId });
  }

  markQueued(db, delegation.id);
  console.info(`delegate: delegation ${delegation.id} waits for a slot`);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      slots.leave(run);
      reject(signal.reason);
    };
    const run: WaitingRun = {
      ruleId,
      delegation,
      start: () => {
        signal.removeEventListener("abort", onAbort);
        const release = slots.activate(run);
        try {
          markSlotAcquired(db, delegation.id);
          resolve(release);
        } catch (err) {
          reject(err);
          release();
        }
      },
    };
    signal.addEventListener("abort", onAbort, { once: true });
    slots.enqueue(run);
  });
}

/** Which limit keeps a delegation waiting for a slot; null if it isn't waiting, or only for as long as it takes to get a free one. */
export function slotShortage(db: DbClient, delegation: DelegationRow): ParallelRunLimit | null {
  if (!delegation.queuedSince || (delegation.state !== "pending" && delegation.state !== "running")) return null;
  return slotsByDatabase.get(db)?.shortage(ruleIdOf(delegation)) ?? null;
}
