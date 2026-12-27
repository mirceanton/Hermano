import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { SettingsResponse } from "@hermano/shared";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { DEFAULT_MESSAGE_TEMPLATE } from "../../delegate/template.js";
import { isWebAddress, settingsInForce } from "../../settings/effective.js";
import { updateSettingsRow } from "../../settings/queries.js";

function toSettingsResponse(config: Config, db: DbClient): SettingsResponse {
  const { publicUrl, timeouts, pushover, messageTemplate, oidcFields, locked } = settingsInForce(db, config);

  return {
    general: {
      publicUrl: { value: publicUrl, locked: locked.publicUrl },
    },
    agent: {
      dispatchTimeoutMs: { value: timeouts.dispatchTimeoutMs, locked: locked.dispatchTimeoutMs },
      awaitingInputTimeoutMs: { value: timeouts.awaitingInputTimeoutMs, locked: locked.awaitingInputTimeoutMs },
    },
    limits: config.limits,
    messageTemplate: {
      value: messageTemplate,
      builtIn: DEFAULT_MESSAGE_TEMPLATE,
    },
    oidc: { locked: locked.oidcIssuerUrl, ...oidcFields },
    pushover: {
      apiTokenSet: Boolean(pushover.apiToken),
      apiTokenLocked: locked.pushoverApiToken,
      userKeySet: Boolean(pushover.userKey),
      userKeyLocked: locked.pushoverUserKey,
      notifyOnCompleted: { value: pushover.notifyOnCompleted, locked: locked.pushoverNotifyOnCompleted },
    },
  };
}

// "" (or whitespace-only) normalizes to null — clears the field — rather
// than being stored as a meaningless empty override.
const nullableString = z
  .string()
  .transform((v) => v.trim())
  .transform((v) => (v === "" ? null : v))
  .nullable()
  .optional();

const nullablePositiveInt = z.number().int().positive().nullable().optional();
const nullableBoolean = z.boolean().nullable().optional();

const updateBodySchema = z.object({
  publicUrl: nullableString,
  dispatchTimeoutMs: nullablePositiveInt,
  awaitingInputTimeoutMs: nullablePositiveInt,
  oidcIssuerUrl: nullableString,
  oidcClientId: nullableString,
  oidcClientSecret: nullableString,
  oidcRedirectUrl: nullableString,
  pushoverApiToken: nullableString,
  pushoverUserKey: nullableString,
  pushoverNotifyOnCompleted: nullableBoolean,
  messageTemplate: nullableString,
});

export function registerSettingsRoutes(app: FastifyInstance, db: DbClient, config: Config): void {
  app.get("/api/settings", async (): Promise<SettingsResponse> => toSettingsResponse(config, db));

  app.patch("/api/settings", async (request, reply) => {
    const parsed = updateBodySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: `invalid settings payload: ${parsed.error.message}` });
      return;
    }

    if (parsed.data.publicUrl && !isWebAddress(parsed.data.publicUrl)) {
      reply.code(400).send({ error: "the public URL must start with http:// or https://" });
      return;
    }

    const { locked } = settingsInForce(db, config);
    const lockedField = updateBodySchema.keyof().options.find((field) => field in parsed.data && locked[field]);
    if (lockedField) {
      reply.code(400).send({ error: `${lockedField} is set via an environment variable and cannot be edited here` });
      return;
    }

    updateSettingsRow(db, parsed.data);
    return toSettingsResponse(config, db) satisfies SettingsResponse;
  });
}
