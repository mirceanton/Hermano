import type { FastifyInstance } from "fastify";
import type { DbClient } from "./db/client.js";
import { suspendRuns } from "./delegate/builtin.js";
import { pushesSent } from "./pushover/client.js";

/** Bounds the whole shutdown, well within the 10 seconds Docker allows by default (Kubernetes: 30). */
const SHUTDOWN_TIMEOUT_MS = 7_000;
/** How long requests in progress may take to finish. Connections still open then, even silent ones, are closed: they would keep the server open for as long as the client likes. */
const CONNECTION_GRACE_MS = 2_000;

export interface ShutdownOptions {
  timeoutMs?: number;
  connectionGraceMs?: number;
}

/**
 * Prepares for the process to exit. Runs of the built-in agent stop right away, whatever clients
 * do meanwhile, for the next start to resume. Then the server closes, and notifications on
 * their way are waited for. Resolves when all is done or the time is up; never throws.
 */
export async function shutDown(app: FastifyInstance, db: DbClient, { timeoutMs = SHUTDOWN_TIMEOUT_MS, connectionGraceMs = CONNECTION_GRACE_MS }: ShutdownOptions = {}): Promise<void> {
  const suspended = suspendRuns(db);
  const force = setTimeout(() => app.server.closeAllConnections(), connectionGraceMs);
  let giveUp: NodeJS.Timeout | undefined;
  const timeUp = new Promise<void>((resolve) => {
    giveUp = setTimeout(() => {
      app.log.warn("the shutdown took too long; exiting anyway");
      resolve();
    }, timeoutMs);
  });
  const finished = Promise.all([suspended, app.close()])
    // Last, since a request in progress can still send one.
    .then(() => pushesSent())
    .catch((err) => app.log.error(err, "shutting down failed; exiting anyway"));
  await Promise.race([finished, timeUp]);
  clearTimeout(force);
  clearTimeout(giveUp);
}
