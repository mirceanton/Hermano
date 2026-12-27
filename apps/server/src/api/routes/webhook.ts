import type { FastifyInstance } from "fastify";
import type { WebhookIngestResult } from "@hermano/shared";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { processWebhook } from "../../ingest/ingest.js";
import { webhookPayloadSchema } from "../../ingest/payload.js";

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

    const { failed, ...counts } = processWebhook(db, config, parsed.data);
    if (failed > 0) {
      // Makes Alertmanager send the notification again.
      reply.code(500).send({ error: `${failed} of ${parsed.data.alerts.length} alerts could not be handled, see Hermano's log` });
      return;
    }
    return counts;
  });
}
