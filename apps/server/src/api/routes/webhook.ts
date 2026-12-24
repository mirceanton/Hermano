import type { FastifyInstance } from "fastify";
import type { WebhookIngestResult } from "@hermano/shared";
import type { Config } from "../../config.js";
import type { AlertRow } from "../../db/schema.js";
import type { DbClient } from "../../db/client.js";
import { cancelWaitingForResolvedAlerts, dispatch } from "../../delegate/delegate.js";
import { processWebhook } from "../../ingest/ingest.js";
import { webhookPayloadSchema } from "../../ingest/payload.js";
import { defaultProfileName } from "../../profiles/config.js";
import { notifyRecurrence, notifyUnmanagedFiring, notifyUnmanagedResolved } from "../../pushover/notify.js";

function notifyAll(
  db: DbClient,
  config: Config,
  alertsToNotify: AlertRow[],
  notify: (db: DbClient, config: Config, alert: AlertRow) => Promise<void>,
): void {
  for (const alert of alertsToNotify) {
    void notify(db, config, alert).catch((err) => {
      console.error(`pushover: notifying for alert ${alert.fingerprint} failed`, err);
    });
  }
}

export function registerWebhookRoute(app: FastifyInstance, db: DbClient, config: Config): void {
  app.post("/api/webhook", async (request, reply): Promise<WebhookIngestResult | undefined> => {
    if (config.webhookSharedSecret) {
      const header = request.headers.authorization;
      if (header !== `Bearer ${config.webhookSharedSecret}`) {
        reply.code(401).send({ error: "invalid or missing webhook token" });
        return;
      }
    }

    const parsed = webhookPayloadSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: `invalid webhook payload: ${parsed.error.message}` });
      return;
    }

    const result = processWebhook(db, parsed.data, defaultProfileName(config.profiles));

    // Fire-and-forget: the runs go on by themselves, outside the
    // request/response cycle — Alertmanager just needs a prompt 200 for
    // its own delivery bookkeeping.
    dispatch(db, config, result.newlyPending);

    // A resolved alert leaves nothing to answer: cancel the delegations waiting for a human or for their turn.
    cancelWaitingForResolvedAlerts(db, config, result.resolvedAlerts);

    // Same fire-and-forget rationale applies to Pushover notifications.
    notifyAll(db, config, result.newlyUnmanaged, notifyUnmanagedFiring);
    notifyAll(db, config, result.resolvedUnmanaged, notifyUnmanagedResolved);
    notifyAll(db, config, result.recurrences, notifyRecurrence);

    return { created: result.created, updated: result.updated, resolved: result.resolved };
  });
}
