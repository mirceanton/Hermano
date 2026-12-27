import type { EventEmitter } from "node:events";

export interface ActiveRun {
  /** Stops the run. */
  controller: AbortController;
  /**
   * Emits "answered" when a person has answered something the run is waiting for (the answer itself
   * is in the database), and "stopped" once the run does nothing anymore.
   */
  events: EventEmitter;
}

/** The runs in progress, including those waiting for a person or a slot, by delegation ID. */
export const activeRuns = new Map<number, ActiveRun>();
