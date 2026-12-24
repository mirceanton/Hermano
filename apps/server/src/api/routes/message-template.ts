import type { FastifyInstance } from "fastify";
import type { MessageTemplatePreview } from "@hermano/shared";
import { DEFAULT_MESSAGE_TEMPLATE, renderMessageTemplate, TEMPLATE_VARIABLES, templateVariables } from "../../delegate/template.js";
import { getAlertById, getLatestAlert } from "../../alerts/queries.js";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { countAlertTriggers } from "../../delegate/queries.js";
import { effectivePublicUrl } from "../../settings/effective.js";
import { getSettingsRow } from "../../settings/queries.js";

export function registerMessageTemplateRoutes(app: FastifyInstance, db: DbClient, config: Config): void {
  app.get("/api/message-template/variables", async () => TEMPLATE_VARIABLES);

  // Renders a (possibly unsaved) template against a real alert so the editor
  // can show what the agent would receive. Without alertId, the most
  // recently updated alert is used.
  app.post<{ Body: { template?: string | null; alertId?: number; ruleName?: string } }>(
    "/api/message-template/preview",
    async (request, reply): Promise<MessageTemplatePreview | void> => {
      const { template, alertId, ruleName } = request.body ?? {};
      const row = alertId != null ? getAlertById(db, alertId) : getLatestAlert(db);
      if (!row) {
        reply.code(404).send({ error: alertId != null ? "alert not found" : "no alerts to preview against yet" });
        return;
      }

      const vars = templateVariables(row, {
        timesFired: countAlertTriggers(db, row.id),
        ruleName: ruleName?.trim() || "(rule name)",
        publicUrl: effectivePublicUrl(config, getSettingsRow(db)),
      });
      return {
        alertId: row.id,
        alertName: row.alertName,
        message: renderMessageTemplate(template?.trim() ? template : DEFAULT_MESSAGE_TEMPLATE, vars),
      };
    },
  );
}
