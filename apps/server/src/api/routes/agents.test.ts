import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { Agent, DelegationRule } from "@hermano/shared";
import { syncEnvAgent } from "../../agents/queries.js";
import { agents } from "../../db/schema.js";
import { createTestDb } from "../../db/test-helpers.js";
import { registerAgentRoutes } from "./agents.js";
import { registerRuleRoutes } from "./rules.js";

function buildTestApp() {
  const db = createTestDb();
  const app = Fastify();
  registerAgentRoutes(app, db);
  registerRuleRoutes(app, db, { profiles: null });
  return { app, db };
}

type App = ReturnType<typeof buildTestApp>["app"];

async function createAgentVia(app: App, body: Record<string, unknown>) {
  return app.inject({ method: "POST", url: "/api/agents", payload: body });
}

async function makeAgent(app: App, name: string, extra: Record<string, unknown> = {}): Promise<Agent> {
  return (await createAgentVia(app, { name, cardUrl: `http://${name}.test/card.json`, ...extra })).json<Agent>();
}

describe("agent routes", () => {
  it("creates an agent and never echoes its bearer token back", async () => {
    const { app } = buildTestApp();
    const res = await createAgentVia(app, {
      name: " sre-bot ",
      cardUrl: " http://sre.test/card.json ",
      auth: { type: "bearer", token: "s3cret" },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<Agent>()).toMatchObject({
      name: "sre-bot",
      cardUrl: "http://sre.test/card.json",
      auth: { type: "bearer", tokenSet: true },
      isEnv: false,
    });
    expect(res.body).not.toContain("s3cret");

    const list = await app.inject({ method: "GET", url: "/api/agents" });
    expect(list.body).not.toContain("s3cret");
    expect(list.json<Agent[]>()).toHaveLength(1);
  });

  it("creates an agent with custom headers, exposing only the header names", async () => {
    const { app } = buildTestApp();
    const res = await createAgentVia(app, {
      name: "a",
      cardUrl: "http://a.test/card.json",
      auth: { type: "headers", headers: [{ name: "X-Api-Key", value: "k-123" }, { name: "X-Team", value: "sre" }] },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<Agent>().auth).toEqual({ type: "headers", headerNames: ["X-Api-Key", "X-Team"] });
    expect(res.body).not.toContain("k-123");
  });

  it("defaults to no auth", async () => {
    const { app } = buildTestApp();
    expect((await makeAgent(app, "a")).auth).toEqual({ type: "none" });
  });

  it.each([
    ["missing name", { cardUrl: "http://a.test" }],
    ["blank name", { name: "  ", cardUrl: "http://a.test" }],
    ["missing card url", { name: "a" }],
    ["not a url", { name: "a", cardUrl: "agent-box" }],
    ["non-http scheme", { name: "a", cardUrl: "ftp://a.test" }],
    ["bearer without a token", { name: "a", cardUrl: "http://a.test", auth: { type: "bearer" } }],
    ["bearer with a blank token", { name: "a", cardUrl: "http://a.test", auth: { type: "bearer", token: "  " } }],
    ["headers with none listed", { name: "a", cardUrl: "http://a.test", auth: { type: "headers", headers: [] } }],
    ["a header without a value", { name: "a", cardUrl: "http://a.test", auth: { type: "headers", headers: [{ name: "X-A" }] } }],
    ["an invalid header name", { name: "a", cardUrl: "http://a.test", auth: { type: "headers", headers: [{ name: "bad name", value: "v" }] } }],
    ["an unknown auth type", { name: "a", cardUrl: "http://a.test", auth: { type: "basic" } }],
  ])("rejects %s with a 400", async (_label, body) => {
    const { app } = buildTestApp();
    const res = await createAgentVia(app, body);
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toBeTruthy();
  });

  it("rejects a duplicate name, and the reserved env agent name, with a 409", async () => {
    const { app } = buildTestApp();
    await makeAgent(app, "sre-bot");
    expect((await createAgentVia(app, { name: "sre-bot", cardUrl: "http://b.test" })).statusCode).toBe(409);
    expect((await createAgentVia(app, { name: "default (env)", cardUrl: "http://b.test" })).statusCode).toBe(409);
  });

  it("patches only what's sent: omitted auth is kept, a new auth replaces it", async () => {
    const { app } = buildTestApp();
    const { id } = await makeAgent(app, "a", { auth: { type: "bearer", token: "s3cret" } });

    const renamed = await app.inject({ method: "PATCH", url: `/api/agents/${id}`, payload: { name: "b" } });
    expect(renamed.json<Agent>()).toMatchObject({ name: "b", cardUrl: "http://a.test/card.json", auth: { type: "bearer", tokenSet: true } });

    const cleared = await app.inject({ method: "PATCH", url: `/api/agents/${id}`, payload: { auth: { type: "none" } } });
    expect(cleared.json<Agent>().auth).toEqual({ type: "none" });
  });

  it("keeps a stored bearer token or header value when its secret is left blank on edit", async () => {
    const { app, db } = buildTestApp();
    const bearer = await makeAgent(app, "bearer", { auth: { type: "bearer", token: "s3cret" } });
    const headers = await makeAgent(app, "headers", {
      auth: { type: "headers", headers: [{ name: "X-A", value: "one" }, { name: "X-B", value: "two" }] },
    });

    await app.inject({ method: "PATCH", url: `/api/agents/${bearer.id}`, payload: { auth: { type: "bearer", token: "" } } });
    // X-A keeps its stored value, X-B is replaced, X-C is new and must bring a value.
    const res = await app.inject({
      method: "PATCH",
      url: `/api/agents/${headers.id}`,
      payload: { auth: { type: "headers", headers: [{ name: "X-A" }, { name: "X-B", value: "three" }, { name: "X-C", value: "four" }] } },
    });
    expect(res.statusCode).toBe(200);
    const missing = await app.inject({
      method: "PATCH",
      url: `/api/agents/${headers.id}`,
      payload: { auth: { type: "headers", headers: [{ name: "X-D" }] } },
    });
    expect(missing.statusCode).toBe(400);

    const rows = Object.fromEntries(db.select().from(agents).all().map((r) => [r.name, r]));
    expect(rows.bearer?.bearerToken).toBe("s3cret");
    expect(rows.headers?.headers).toEqual({ "X-A": "one", "X-B": "three", "X-C": "four" });
  });

  it("lets an agent be saved under its own name, but not another agent's", async () => {
    const { app } = buildTestApp();
    const a = await makeAgent(app, "a");
    await makeAgent(app, "b");

    const same = await app.inject({ method: "PATCH", url: `/api/agents/${a.id}`, payload: { name: "a", cardUrl: "http://a2.test" } });
    expect(same.statusCode).toBe(200);
    const clash = await app.inject({ method: "PATCH", url: `/api/agents/${a.id}`, payload: { name: "b" } });
    expect(clash.statusCode).toBe(409);
  });

  it("404s patching or deleting an agent that doesn't exist", async () => {
    const { app } = buildTestApp();
    expect((await app.inject({ method: "PATCH", url: "/api/agents/99", payload: { name: "x" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: "/api/agents/99" })).statusCode).toBe(404);
  });
});

describe("the default agent", () => {
  it("is the first agent created, and only that one", async () => {
    const { app } = buildTestApp();
    const first = await makeAgent(app, "first");
    const second = await makeAgent(app, "second");
    expect([first.isDefault, second.isDefault]).toEqual([true, false]);
  });

  it("moves when another agent is made the default, leaving exactly one", async () => {
    const { app } = buildTestApp();
    const first = await makeAgent(app, "first");
    const second = await makeAgent(app, "second");

    const res = await app.inject({ method: "PATCH", url: `/api/agents/${second.id}`, payload: { isDefault: true } });
    expect(res.json<Agent>().isDefault).toBe(true);

    const list = (await app.inject({ method: "GET", url: "/api/agents" })).json<Agent[]>();
    expect(list.filter((a) => a.isDefault).map((a) => a.id)).toEqual([second.id]);
    expect(list.find((a) => a.id === first.id)?.isDefault).toBe(false);
  });

  it("can't be unset directly: it must be moved to another agent", async () => {
    const { app } = buildTestApp();
    const first = await makeAgent(app, "first");
    const res = await app.inject({ method: "PATCH", url: `/api/agents/${first.id}`, payload: { isDefault: false } });
    expect(res.statusCode).toBe(400);
  });

  it("can't be deleted until another agent is made the default", async () => {
    const { app } = buildTestApp();
    const first = await makeAgent(app, "first");
    const second = await makeAgent(app, "second");

    const blocked = await app.inject({ method: "DELETE", url: `/api/agents/${first.id}` });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json<{ error: string }>().error).toContain("default");

    await app.inject({ method: "PATCH", url: `/api/agents/${second.id}`, payload: { isDefault: true } });
    expect((await app.inject({ method: "DELETE", url: `/api/agents/${first.id}` })).statusCode).toBe(204);
  });
});

describe("the env-defined agent", () => {
  function appWithEnvAgent() {
    const built = buildTestApp();
    syncEnvAgent(built.db, { cardUrl: "http://env.test/card.json", token: "env-token" });
    return built;
  }

  it("is listed as the default, read-only agent, without its token", async () => {
    const { app } = appWithEnvAgent();
    const list = await app.inject({ method: "GET", url: "/api/agents" });
    expect(list.body).not.toContain("env-token");
    expect(list.json<Agent[]>()).toMatchObject([
      { name: "default (env)", cardUrl: "http://env.test/card.json", auth: { type: "bearer", tokenSet: true }, isDefault: true, isEnv: true },
    ]);
  });

  it("can't be edited or deleted", async () => {
    const { app } = appWithEnvAgent();
    const [env] = (await app.inject({ method: "GET", url: "/api/agents" })).json<Agent[]>();
    expect((await app.inject({ method: "PATCH", url: `/api/agents/${env!.id}`, payload: { name: "x" } })).statusCode).toBe(409);
    expect((await app.inject({ method: "DELETE", url: `/api/agents/${env!.id}` })).statusCode).toBe(409);
  });

  it("stays the default: no other agent can take over", async () => {
    const { app } = appWithEnvAgent();
    const other = await makeAgent(app, "other");
    expect(other.isDefault).toBe(false);

    const res = await app.inject({ method: "PATCH", url: `/api/agents/${other.id}`, payload: { isDefault: true } });
    expect(res.statusCode).toBe(409);
  });
});

describe("deleting an agent used by rules", () => {
  it("is refused while a rule still routes to it, naming the rule, and allowed once freed", async () => {
    const { app } = buildTestApp();
    await makeAgent(app, "default-bot");
    const agent = await makeAgent(app, "sre-bot");
    const rule = (
      await app.inject({
        method: "POST",
        url: "/api/rules",
        payload: { name: "crashloops", matchers: { alertname: "Crash" }, agentId: agent.id },
      })
    ).json<DelegationRule>();

    const blocked = await app.inject({ method: "DELETE", url: `/api/agents/${agent.id}` });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json<{ error: string }>().error).toContain("crashloops");

    // Moving the rule back to the default agent frees the agent.
    await app.inject({ method: "PATCH", url: `/api/rules/${rule.id}`, payload: { agentId: null } });
    expect((await app.inject({ method: "DELETE", url: `/api/agents/${agent.id}` })).statusCode).toBe(204);
  });
});

describe("rule routes with agents", () => {
  it("defaults agentId to null (the default agent) when omitted", async () => {
    const { app } = buildTestApp();
    const res = await app.inject({ method: "POST", url: "/api/rules", payload: { name: "r", matchers: { a: "b" } } });
    expect(res.statusCode).toBe(201);
    expect(res.json<DelegationRule>().agentId).toBeNull();
  });

  it("rejects an agentId that doesn't exist, on create and on update", async () => {
    const { app } = buildTestApp();
    const create = await app.inject({ method: "POST", url: "/api/rules", payload: { name: "r", matchers: { a: "b" }, agentId: 42 } });
    expect(create.statusCode).toBe(400);

    const rule = (await app.inject({ method: "POST", url: "/api/rules", payload: { name: "r", matchers: { a: "b" } } })).json<DelegationRule>();
    const update = await app.inject({ method: "PATCH", url: `/api/rules/${rule.id}`, payload: { agentId: 42 } });
    expect(update.statusCode).toBe(400);
  });

  it("keeps the agent when an unrelated field is patched, and moves it when agentId is sent", async () => {
    const { app } = buildTestApp();
    const agent = await makeAgent(app, "sre-bot");
    const rule = (
      await app.inject({ method: "POST", url: "/api/rules", payload: { name: "r", matchers: { a: "b" }, agentId: agent.id } })
    ).json<DelegationRule>();
    expect(rule.agentId).toBe(agent.id);

    const toggled = await app.inject({ method: "PATCH", url: `/api/rules/${rule.id}`, payload: { enabled: false } });
    expect(toggled.json<DelegationRule>().agentId).toBe(agent.id);

    const moved = await app.inject({ method: "PATCH", url: `/api/rules/${rule.id}`, payload: { agentId: null } });
    expect(moved.json<DelegationRule>().agentId).toBeNull();
  });

  describe("OAuth client credentials", () => {
    const oauth = { type: "oauth", tokenUrl: "https://idp.test/token", clientId: "hermano", clientSecret: "oauth-s3cret", scope: " a2a ", audience: "" };

    it("stores the credentials and never echoes the secret", async () => {
      const { app, db } = buildTestApp();
      const res = await createAgentVia(app, { name: "gw", cardUrl: "http://gw.test/card.json", auth: oauth });

      expect(res.statusCode).toBe(201);
      expect(res.json<Agent>().auth).toEqual({ type: "oauth", tokenUrl: "https://idp.test/token", clientId: "hermano", secretSet: true, scope: "a2a", audience: null });
      expect(res.body).not.toContain("oauth-s3cret");
      expect((await app.inject({ method: "GET", url: "/api/agents" })).body).not.toContain("oauth-s3cret");
      expect(db.select().from(agents).get()).toMatchObject({ authType: "oauth", oauthClientSecret: "oauth-s3cret", oauthScope: "a2a", oauthAudience: null });
    });

    it("validates the required fields", async () => {
      const { app } = buildTestApp();
      const post = (auth: Record<string, unknown>) => createAgentVia(app, { name: "gw", cardUrl: "http://gw.test/card.json", auth });

      expect((await post({ ...oauth, tokenUrl: "not a url" })).statusCode).toBe(400);
      expect((await post({ ...oauth, tokenUrl: "ftp://idp.test/token" })).statusCode).toBe(400);
      expect((await post({ ...oauth, clientId: " " })).statusCode).toBe(400);
      const noSecret = await post({ ...oauth, clientSecret: "" });
      expect(noSecret.statusCode).toBe(400);
      expect(noSecret.json()).toEqual({ error: "a client secret is required" });
    });

    it("keeps the stored secret when it is left blank on edit, and drops it when switching type", async () => {
      const { app, db } = buildTestApp();
      const agent = await makeAgent(app, "gw", { auth: oauth });

      const kept = await app.inject({ method: "PATCH", url: `/api/agents/${agent.id}`, payload: { auth: { ...oauth, clientSecret: "", clientId: "other" } } });
      expect(kept.statusCode).toBe(200);
      expect(kept.json<Agent>().auth).toMatchObject({ type: "oauth", clientId: "other", secretSet: true });
      expect(db.select().from(agents).get()).toMatchObject({ oauthClientSecret: "oauth-s3cret", oauthClientId: "other" });

      await app.inject({ method: "PATCH", url: `/api/agents/${agent.id}`, payload: { auth: { type: "bearer", token: "t" } } });
      expect(db.select().from(agents).get()).toMatchObject({ authType: "bearer", oauthClientSecret: null, oauthTokenUrl: null });

      // A blank secret can't be borrowed from a stored one of another auth type.
      const res = await app.inject({ method: "PATCH", url: `/api/agents/${agent.id}`, payload: { auth: { ...oauth, clientSecret: "" } } });
      expect(res.statusCode).toBe(400);
    });
  });
});
