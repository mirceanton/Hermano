import { EventEmitter } from "node:events";
import type { LiveTurn } from "@hermano/shared";

/**
 * What is happening to delegations right now, for those who are watching: a
 * turn while the model writes it, which isn't stored until it is complete, and
 * that something about a delegation was stored. Nothing depends on it being seen.
 */

const changes = new EventEmitter().setMaxListeners(0);
const liveTurns = new Map<number, () => LiveTurn>();

/** What changed: only the turn being written, or something that is stored. */
export type DelegationChange = "live" | "stored";

/** Tells the watchers of a delegation that something stored about it changed. They only look later, so this may be called within a transaction. */
export function delegationChanged(delegationId: number): void {
  changes.emit(String(delegationId), "stored" satisfies DelegationChange);
}

/** Shows the turn being written, or with null that there is none anymore. `read` is only called when somebody is watching. */
export function setLiveTurn(delegationId: number, read: (() => LiveTurn) | null): void {
  if (read) liveTurns.set(delegationId, read);
  else if (!liveTurns.delete(delegationId)) return;
  changes.emit(String(delegationId), "live" satisfies DelegationChange);
}

export function getLiveTurn(delegationId: number): LiveTurn | null {
  return liveTurns.get(delegationId)?.() ?? null;
}

/** Calls `onChange` on every change of a delegation, until the returned function is called. */
export function watchDelegation(delegationId: number, onChange: (change: DelegationChange) => void): () => void {
  changes.on(String(delegationId), onChange);
  return () => void changes.off(String(delegationId), onChange);
}
