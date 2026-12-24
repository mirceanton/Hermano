import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { DelegationRule, MessageTemplatePreview, SettingsResponse } from "@hermano/shared";
import { DEFAULT_MESSAGE_TEMPLATE } from "../../delegate/template.js";
import { loadConfig } from "../../config.js";
import { alerts } from "../../db/schema.js";
import { createTestDb } from "../../db/test-helpers.js";
import { registerMessageTemplateRoutes } from "./message-template.js";
import { registerRuleRoutes } from "./rules.js";
import { registerSettingsRoutes } from "./settings.js";

function buildTestApp() {
  const db = createTestDb();
  const config = loadConfig({ HERMANO_DATABASE_PATH: "/data/hermano.sqlite3", HERMANO_PUBLIC_URL: "https://hermano.test" });
  const app = Fastify();
  registerSettingsRoutes(app, db, config);
  registerRuleRoutes(app, db, { profiles: null });
  registerMessageTemplateRoutes(app, db, config);
  return { app, db };
}

function insertAlert(db: ReturnType<typeof createTestDb>, name: string) {
  const now = new Date();
  return db
    .insert(alerts)
    .values({
      fingerprint: name,
      alertName: name,
      severity: "warning",
      labels: { job: "api" },
      annotations: {},
      generatorUrl: "",
      startsAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
}

describe("default message template (settings)", () => {
  it("starts as the built-in template", async () => {
    const { app } = buildTestApp();
    const res = (await app.inject({ method: "GET", url: "/api/settings" })).json<SettingsResponse>();
    expect(res.messageTemplate).toEqual({ value: DEFAULT_MESSAGE_TEMPLATE, builtIn: DEFAULT_MESSAGE_TEMPLATE });
  });

  it("saves a custom template and resets to the built-in one when cleared", async () => {
    const { app } = buildTestApp();
    const patch = (messageTemplate: string | null) => app.inject({ method: "PATCH", url: "/api/settings", payload: { messageTemplate } });

    expect((await patch("Look at {{alertName}}")).json<SettingsResponse>().messageTemplate.value).toBe("Look at {{alertName}}");
    const reset = (await patch(null)).json<SettingsResponse>();
    expect(reset.messageTemplate.value).toBe(DEFAULT_MESSAGE_TEMPLATE);
  });
});

describe("rule template override", () => {
  it("stores an override, and treats blank as no override", async () => {
    const { app } = buildTestApp();
    const created = (
      await app.inject({ method: "POST", url: "/api/rules", payload: { name: "r", matchers: { a: "b" }, messageTemplate: "X {{alertName}}" } })
    ).json<DelegationRule>();
    expect(created.messageTemplate).toBe("X {{alertName}}");

    const cleared = (await app.inject({ method: "PATCH", url: `/api/rules/${created.id}`, payload: { messageTemplate: "  " } })).json<DelegationRule>();
    expect(cleared.messageTemplate).toBeNull();

    const untouched = (await app.inject({ method: "PATCH", url: `/api/rules/${created.id}`, payload: { name: "r2" } })).json<DelegationRule>();
    expect(untouched.messageTemplate).toBeNull();
  });
});

describe("template preview", () => {
  it("renders an unsaved template against a given alert", async () => {
    const { app, db } = buildTestApp();
    const alert = insertAlert(db, "HighCpu");
    const res = await app.inject({
      method: "POST",
      url: "/api/message-template/preview",
      payload: { template: "{{alertName}} {{labels.job}} {{dashboardUrl}} {{bogus}}", alertId: alert.id },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<MessageTemplatePreview>()).toMatchObject({
      alertId: alert.id,
      message: `HighCpu api https://hermano.test/alerts/${alert.id} `,
    });
  });

  it("defaults to the latest alert and the built-in template", async () => {
    const { app, db } = buildTestApp();
    insertAlert(db, "Old");
    const latest = insertAlert(db, "Newer");
    const res = (await app.inject({ method: "POST", url: "/api/message-template/preview", payload: {} })).json<MessageTemplatePreview>();
    expect(res.alertId).toBe(latest.id);
    expect(res.message).toContain("Alert: Newer");
  });

  it("404s when there is no alert to preview against", async () => {
    const { app } = buildTestApp();
    expect((await app.inject({ method: "POST", url: "/api/message-template/preview", payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/message-template/preview", payload: { alertId: 99 } })).statusCode).toBe(404);
  });
});
