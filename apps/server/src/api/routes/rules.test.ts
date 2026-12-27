import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { DelegationRule } from "@hermano/shared";
import { createTestDb } from "../../db/test-helpers.js";
import { parseProfilesConfig } from "../../profiles/config.js";
import { createRule, getRule, listRules } from "../../rules/queries.js";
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
  const post = (payload: object) => app.inject({ method: "POST", url: "/api/rules", payload: { name: "r", matchers: { a: "b" }, ...payload } });
  const patch = (id: number, payload: object) => app.inject({ method: "PATCH", url: `/api/rules/${id}`, payload });
  return { db, post, patch };
}

describe("a rule's profile", () => {
  it("must exist, and null is the default one", async () => {
    const { post, patch } = setup();

    expect((await post({ profile: "nope" })).json()).toEqual({ error: "profile not found" });

    const rule = (await post({ profile: "sre" })).json<DelegationRule>();
    expect(rule.profile).toBe("sre");
    expect((await patch(rule.id, { profile: "nope" })).json()).toEqual({ error: "profile not found" });
    expect((await patch(rule.id, { name: "renamed" })).json()).toMatchObject({ profile: "sre" });
    expect((await patch(rule.id, { profile: null })).json()).toMatchObject({ profile: null });
  });

  it("may stay when it has disappeared from the config file, so the rule can still be edited", async () => {
    const { db, patch } = setup();
    const { id } = createRule(db, { name: "r", matchers: { a: "b" }, enabled: true, profile: "gone" });

    expect((await patch(id, { name: "renamed", profile: "gone" })).json()).toMatchObject({ name: "renamed", profile: "gone" });
  });
});

describe("a rule's timeouts and limits", () => {
  const fields = ["dispatchTimeoutMs", "awaitingInputTimeoutMs", "maxTurns", "maxTokens"] as const;

  it.each(fields)("can override %s, and go back to the default", async (field) => {
    const { post, patch } = setup();
    expect((await post({ matchers: { plain: "yes" } })).json()).toMatchObject({ [field]: null });

    const rule = (await post({ [field]: 5 })).json<DelegationRule>();
    expect(rule[field]).toBe(5);
    expect((await patch(rule.id, { name: "renamed" })).json()).toMatchObject({ [field]: 5 });
    expect((await patch(rule.id, { [field]: 6 })).json()).toMatchObject({ [field]: 6 });
    expect((await patch(rule.id, { [field]: null })).json()).toMatchObject({ [field]: null });
  });

  it.each(fields)("must have a positive whole number as %s", async (field) => {
    const { post, patch } = setup();
    const { id } = (await post({})).json<DelegationRule>();

    for (const value of [0, -1, 1.5, "5", 1e300]) {
      expect((await post({ matchers: { c: "d" }, [field]: value })).statusCode).toBe(400);
      expect((await patch(id, { [field]: value })).json()).toEqual({ error: expect.stringContaining("must be positive whole numbers") });
    }
  });
});

describe("refusals", () => {
  it("are the same for a new rule and an edited one", async () => {
    const { db, post, patch } = setup();
    createRule(db, { name: "other", matchers: { taken: "yes" }, enabled: false });
    const { id } = (await post({})).json<DelegationRule>();

    const refusals = [
      [{ name: "  " }, 400, "name is required"],
      [{ matchers: {} }, 400, "at least one matcher is required"],
      [{ name: 5 }, 400, "name must be text"],
      [{ matchers: { taken: "yes" } }, 409, "a rule with these exact matchers already exists"],
    ] as const;
    for (const [payload, status, error] of refusals) {
      for (const response of [await post({ matchers: { new: "yes" }, ...payload }), await patch(id, payload)]) {
        expect(response.statusCode).toBe(status);
        expect(response.json()).toEqual({ error });
      }
    }
    expect((await patch(id, { name: "  ", matchers: {} })).statusCode).toBe(400);
    expect(getRule(db, id)).toMatchObject({ name: "r", matchers: { a: "b" } });
    expect(listRules(db)).toHaveLength(2);
  });

  it("of an edit are 404 for an unknown rule, whatever else is wrong with it", async () => {
    const { post, patch } = setup();
    await post({});
    for (const payload of [{}, { name: "renamed" }, { name: "" }, { matchers: { a: "b" } }, { profile: "nope" }, { maxTurns: 0 }]) {
      const response = await patch(99, payload);
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "rule not found" });
    }
  });
});
