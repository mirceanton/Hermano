import type { DelegationOutcome } from "./types.js";

/** What follows from an outcome, wherever Hermano has to decide something by it. */
export interface OutcomeFacts {
  /** Counts towards the success rate: the alert got dealt with, or turned out not to need dealing with. */
  successful: boolean;
  /** The agent says that it did something about the problem. If the alert fires again, that didn't hold. */
  claimsFix: boolean;
  /** Nobody is dealing with the alert anymore, so while it is active a person has to look at it. */
  needsAttention: boolean;
  /**
   * An operator will usually want to simply try again. Deliberately not everything that needs attention: after
   * `needs_human` and `unreported` the agent did finish, and a person should read what it wrote first.
   */
  retryable: boolean;
}

/** Every outcome, in the order in which they are listed to people. A new one doesn't compile until all its facts are given. */
export const OUTCOME_FACTS: Readonly<Record<DelegationOutcome, Readonly<OutcomeFacts>>> = {
  resolved: { successful: true, claimsFix: true, needsAttention: false, retryable: false },
  mitigated: { successful: true, claimsFix: true, needsAttention: false, retryable: false },
  no_action_needed: { successful: true, claimsFix: false, needsAttention: false, retryable: false },
  needs_human: { successful: false, claimsFix: false, needsAttention: true, retryable: false },
  failed: { successful: false, claimsFix: false, needsAttention: true, retryable: true },
  timed_out: { successful: false, claimsFix: false, needsAttention: true, retryable: true },
  limit_exceeded: { successful: false, claimsFix: false, needsAttention: true, retryable: true },
  cancelled: { successful: false, claimsFix: false, needsAttention: true, retryable: true },
  dispatch_failed: { successful: false, claimsFix: false, needsAttention: true, retryable: true },
  unreported: { successful: false, claimsFix: false, needsAttention: true, retryable: false },
};

/** Typed as non-empty, which the database schema asks for. */
export const DELEGATION_OUTCOMES = Object.keys(OUTCOME_FACTS) as [DelegationOutcome, ...DelegationOutcome[]];

/** Whether a fact holds for the outcome of a delegation. None does while there is no delegation or it hasn't finished. */
export function outcomeIs(fact: keyof OutcomeFacts, outcome: DelegationOutcome | null | undefined): boolean {
  return outcome != null && OUTCOME_FACTS[outcome][fact];
}
