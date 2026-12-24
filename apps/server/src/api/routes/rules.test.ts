import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { DelegationRule } from "@hermano/shared";
import { createAgent, NO_AUTH } from "../../agents/queries.js";
import { createTestDb } from "../../db/test-helpers.js";
import { parseProfilesConfig } from "../../profiles/config.js";
import { createRule } from "../../rules/queries.js";
import { registerRuleRoutes } from "./rules.js";

const profiles = parseProfilesConfig(
  `
llms: { gateway: { baseUrl: "http://gateway.test/v1" } }
profiles: { sre: { default: true, llm: gateway, model: m, systemPrompt: p } }
`,
  {},
);

function setup() {
  const db = createTestDb();
  const app = Fastify();
  registerRuleRoutes(app, db, { profiles });
  const agentId = createAgent(db, { name: "bot", cardUrl: "http://bot.test", ...NO_AUTH }).id;
  const post = (payload: object) => app.inject({ method: "POST", url: "/api/rules", payload: { name: "r", matchers: { a: "b" }, ...payload } });
  const patch = (id: number, payload: object) => app.inject({ method: "PATCH", url: `/api/rules/${id}`, payload });
  return { db, agentId, post, patch };
}

describe("a rule's profile", () => {
  it("must exist, and can't be combined with an agent", async () => {
    const { agentId, post, patch } = setup();

    expect((await post({ profile: "nope" })).json()).toEqual({ error: "profile not found" });
    expect((await post({ profile: "sre", agentId })).statusCode).toBe(400);

    const rule = (await post({ profile: "sre" })).json<DelegationRule>();
    expect(rule.profile).toBe("sre");
    expect((await patch(rule.id, { profile: "nope" })).json()).toEqual({ error: "profile not found" });
    expect((await patch(rule.id, { agentId })).statusCode).toBe(400);

    expect((await patch(rule.id, { agentId, profile: null })).json()).toMatchObject({ agentId, profile: null });
    expect((await patch(rule.id, { agentId: null, profile: null })).json()).toMatchObject({ agentId: null, profile: null });
  });

  it("may stay when it has disappeared from the config file, so the rule can still be edited", async () => {
    const { db, patch } = setup();
    const { id } = createRule(db, { name: "r", matchers: { a: "b" }, enabled: true, agentId: null, profile: "gone" });

    expect((await patch(id, { name: "renamed", profile: "gone" })).json()).toMatchObject({ name: "renamed", profile: "gone" });
  });
});
