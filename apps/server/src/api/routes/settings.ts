import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { SettingsResponse } from "@hermano/shared";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { DEFAULT_MESSAGE_TEMPLATE, effectiveMessageTemplate } from "../../a2a/template.js";
import { effectiveDispatchConfig, effectiveMcpToken, effectivePublicUrl, effectivePushoverConfig } from "../../settings/effective.js";
import { getSettingsRow, updateSettingsRow, type SettingsPatch } from "../../settings/queries.js";

function toSettingsResponse(config: Config, db: DbClient): SettingsResponse {
  const settings = getSettingsRow(db);
  const locks = config.envLocks;
  const dispatch = effectiveDispatchConfig(config, settings);
  const pushover = effectivePushoverConfig(config, settings);

  return {
    general: {
      publicUrl: { value: effectivePublicUrl(config, settings), locked: locks.publicUrl },
    },
    agent: {
      dispatchTimeoutMs: { value: dispatch.dispatchTimeoutMs, locked: locks.dispatchTimeoutMs },
      awaitingInputTimeoutMs: { value: dispatch.awaitingInputTimeoutMs, locked: locks.awaitingInputTimeoutMs },
      pollIntervalMs: { value: dispatch.pollIntervalMs, locked: locks.pollIntervalMs },
    },
    limits: config.limits,
    messageTemplate: {
      value: effectiveMessageTemplate(null, settings.messageTemplate),
      builtIn: DEFAULT_MESSAGE_TEMPLATE,
    },
    mcp: {
      tokenSet: Boolean(effectiveMcpToken(config, settings)),
      tokenLocked: locks.mcpToken,
    },
    oidc: {
      locked: locks.oidc,
      issuerUrl: locks.oidc ? (config.oidc?.issuerUrl ?? "") : (settings.oidcIssuerUrl ?? ""),
      clientId: locks.oidc ? (config.oidc?.clientId ?? "") : (settings.oidcClientId ?? ""),
      clientSecretSet: locks.oidc ? Boolean(config.oidc?.clientSecret) : Boolean(settings.oidcClientSecret),
      redirectUrl: locks.oidc ? (config.oidc?.redirectUrl ?? "") : (settings.oidcRedirectUrl ?? ""),
    },
    pushover: {
      apiTokenSet: Boolean(pushover.apiToken),
      apiTokenLocked: locks.pushoverApiToken,
      userKeySet: Boolean(pushover.userKey),
      userKeyLocked: locks.pushoverUserKey,
      notifyOnCompleted: { value: pushover.notifyOnCompleted, locked: locks.pushoverNotifyOnCompleted },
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
  pollIntervalMs: nullablePositiveInt,
  oidcIssuerUrl: nullableString,
  oidcClientId: nullableString,
  oidcClientSecret: nullableString,
  oidcRedirectUrl: nullableString,
  pushoverApiToken: nullableString,
  pushoverUserKey: nullableString,
  pushoverNotifyOnCompleted: nullableBoolean,
  mcpToken: nullableString,
  messageTemplate: nullableString,
});

// Maps each editable body field to the EnvLocks key (if any) that locks it.
const FIELD_LOCKS = {
  publicUrl: "publicUrl",
  dispatchTimeoutMs: "dispatchTimeoutMs",
  awaitingInputTimeoutMs: "awaitingInputTimeoutMs",
  pollIntervalMs: "pollIntervalMs",
  oidcIssuerUrl: "oidc",
  oidcClientId: "oidc",
  oidcClientSecret: "oidc",
  oidcRedirectUrl: "oidc",
  pushoverApiToken: "pushoverApiToken",
  pushoverUserKey: "pushoverUserKey",
  pushoverNotifyOnCompleted: "pushoverNotifyOnCompleted",
  mcpToken: "mcpToken",
} as const;

export function registerSettingsRoutes(app: FastifyInstance, db: DbClient, config: Config): void {
  app.get("/api/settings", async (): Promise<SettingsResponse> => toSettingsResponse(config, db));

  app.patch("/api/settings", async (request, reply) => {
    const parsed = updateBodySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send({ error: `invalid settings payload: ${parsed.error.message}` });
      return;
    }

    for (const [field, lockKey] of Object.entries(FIELD_LOCKS)) {
      if (field in parsed.data && config.envLocks[lockKey]) {
        reply.code(400).send({ error: `${field} is set via an environment variable and cannot be edited here` });
        return;
      }
    }

    updateSettingsRow(db, parsed.data as SettingsPatch);
    return toSettingsResponse(config, db) satisfies SettingsResponse;
  });
}
