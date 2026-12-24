import { describe, expect, it } from "vitest";
import { agents, alerts, delegations } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import { createRule } from "../rules/queries.js";
import {
  agentNameExists,
  bearerAuth,
  createAgent,
  deleteAgent,
  ENV_AGENT_NAME,
  getAgent,
  getDefaultAgent,
  listAgents,
  NO_AUTH,
  resolveAgent,
  rulesWithoutAgentWarning,
  ruleNamesUsingAgent,
  setDefaultAgent,
  syncEnvAgent,
  updateAgent,
} from "./queries.js";

const newAgent = (db: ReturnType<typeof createTestDb>, name: string) => createAgent(db, { name, cardUrl: `http://${name}.test`, ...NO_AUTH });

describe("agent CRUD", () => {
  it("lists agents alphabetically by name", () => {
    const db = createTestDb();
    newAgent(db, "sre-bot");
    createAgent(db, { name: "db-bot", cardUrl: "http://db.test", ...bearerAuth("k") });
    expect(listAgents(db).map((a) => a.name)).toEqual(["db-bot", "sre-bot"]);
  });

  it("updates only the supplied fields", () => {
    const db = createTestDb();
    const agent = createAgent(db, { name: "sre-bot", cardUrl: "http://sre.test", ...bearerAuth("secret") });

    updateAgent(db, agent.id, { cardUrl: "http://sre-2.test" });
    expect(getAgent(db, agent.id)).toMatchObject({ name: "sre-bot", cardUrl: "http://sre-2.test", authType: "bearer", bearerToken: "secret" });

    updateAgent(db, agent.id, NO_AUTH);
    expect(getAgent(db, agent.id)).toMatchObject({ authType: "none", bearerToken: null });
  });

  it("returns null when updating an agent that doesn't exist", () => {
    expect(updateAgent(createTestDb(), 999, { name: "x" })).toBeNull();
  });

  it("rejects a duplicate name at the database level", () => {
    const db = createTestDb();
    newAgent(db, "sre-bot");
    expect(() => newAgent(db, "sre-bot")).toThrow();
  });
});

describe("agentNameExists", () => {
  it("detects a taken name, but not against the agent being edited", () => {
    const db = createTestDb();
    const a = newAgent(db, "a");
    const b = newAgent(db, "b");

    expect(agentNameExists(db, "a")).toBe(true);
    expect(agentNameExists(db, "a", a.id)).toBe(false);
    expect(agentNameExists(db, "a", b.id)).toBe(true);
    expect(agentNameExists(db, "nope")).toBe(false);
  });
});

describe("the default agent", () => {
  it("is the first agent created; later ones start as non-default", () => {
    const db = createTestDb();
    const first = newAgent(db, "first");
    const second = newAgent(db, "second");
    expect([first.isDefault, second.isDefault]).toEqual([true, false]);
    expect(getDefaultAgent(db)?.id).toBe(first.id);
  });

  it("moves with setDefaultAgent, always leaving exactly one", () => {
    const db = createTestDb();
    newAgent(db, "first");
    const second = newAgent(db, "second");

    expect(setDefaultAgent(db, second.id)).toBe(true);
    expect(listAgents(db).filter((a) => a.isDefault).map((a) => a.id)).toEqual([second.id]);
    expect(setDefaultAgent(db, 999)).toBe(false);
    expect(getDefaultAgent(db)?.id).toBe(second.id);
  });

  it("is enforced by the database: two defaults can't coexist", () => {
    const db = createTestDb();
    newAgent(db, "first");
    expect(() =>
      db.insert(agents).values({ name: "x", cardUrl: "http://x.test", isDefault: true, createdAt: new Date(), updatedAt: new Date() }).run(),
    ).toThrow();
  });
});

describe("resolveAgent", () => {
  it("prefers the rule's agent, falls back to the default, and is null with neither", () => {
    const db = createTestDb();
    expect(resolveAgent(db, null)).toBeNull();
    const fallback = newAgent(db, "fallback");
    const own = newAgent(db, "own");

    expect(resolveAgent(db, own.id)?.id).toBe(own.id);
    expect(resolveAgent(db, null)?.id).toBe(fallback.id);
  });
});

describe("deleting an agent", () => {
  it("is blocked at the database level while a rule still routes to it", () => {
    const db = createTestDb();
    newAgent(db, "default-bot");
    const agent = newAgent(db, "sre-bot");
    createRule(db, { name: "crashloops", matchers: { alertname: "Crash" }, enabled: true, agentId: agent.id });
    createRule(db, { name: "unrelated", matchers: { alertname: "Other" }, enabled: true, agentId: null });

    expect(ruleNamesUsingAgent(db, agent.id)).toEqual(["crashloops"]);
    expect(() => deleteAgent(db, agent.id)).toThrow();
    expect(getAgent(db, agent.id)).not.toBeNull();
  });

  it("succeeds once no rule uses it, nulling out (not deleting) delegations that were routed there", () => {
    const db = createTestDb();
    const agent = newAgent(db, "sre-bot");
    const now = new Date();
    const alert = db
      .insert(alerts)
      .values({ fingerprint: "fp1", alertName: "A", labels: {}, annotations: {}, startsAt: now, createdAt: now, updatedAt: now })
      .returning()
      .get();
    db.insert(delegations)
      .values({
        alertId: alert.id,
        agentId: agent.id,
        ruleSnapshot: { name: "r", agent: "sre-bot" },
        state: "finished",
        outcome: "resolved",
        delegatedAt: now,
        createdAt: now,
      })
      .run();

    expect(deleteAgent(db, agent.id)).toBe(true);

    const row = db.select().from(delegations).get()!;
    expect(row.agentId).toBeNull();
    // The frozen name survives, which is what marks it "was routed somewhere, now gone" vs. "no default".
    expect(row.ruleSnapshot.agent).toBe("sre-bot");
  });
});

describe("syncEnvAgent", () => {
  const ENV = { cardUrl: "http://env.test/card.json", token: "env-token" };

  it("creates the default (env) agent with a bearer token, and makes it the default over an existing one", () => {
    const db = createTestDb();
    const existing = newAgent(db, "mine");

    syncEnvAgent(db, ENV);

    const env = getDefaultAgent(db)!;
    expect(env).toMatchObject({ name: ENV_AGENT_NAME, cardUrl: ENV.cardUrl, authType: "bearer", bearerToken: "env-token", isEnv: true, isDefault: true });
    expect(getAgent(db, existing.id)?.isDefault).toBe(false);
  });

  it("uses no auth when there is no token", () => {
    const db = createTestDb();
    syncEnvAgent(db, { cardUrl: ENV.cardUrl, token: undefined });
    expect(getDefaultAgent(db)).toMatchObject({ authType: "none", bearerToken: null });
  });

  it("uses OAuth client credentials when the env defines them", () => {
    const db = createTestDb();
    const oauth = { tokenUrl: "http://idp.test/token", clientId: "hermano", clientSecret: "shh", scope: "a2a", audience: undefined };
    syncEnvAgent(db, { cardUrl: ENV.cardUrl, token: undefined, oauth });
    expect(getDefaultAgent(db)).toMatchObject({
      authType: "oauth",
      bearerToken: null,
      oauthTokenUrl: "http://idp.test/token",
      oauthClientId: "hermano",
      oauthClientSecret: "shh",
      oauthScope: "a2a",
      oauthAudience: null,
    });

    // Going back to a bearer token clears the OAuth columns.
    syncEnvAgent(db, ENV);
    expect(getDefaultAgent(db)).toMatchObject({ authType: "bearer", bearerToken: "env-token", oauthTokenUrl: null, oauthClientSecret: null });
  });

  it("updates the same agent in place on the next startup", () => {
    const db = createTestDb();
    syncEnvAgent(db, ENV);
    const created = getDefaultAgent(db)!;

    syncEnvAgent(db, { cardUrl: "http://env-2.test/card.json", token: undefined });

    expect(listAgents(db)).toHaveLength(1);
    expect(getDefaultAgent(db)).toMatchObject({ id: created.id, cardUrl: "http://env-2.test/card.json", authType: "none", bearerToken: null });
  });

  it("moves a pre-existing agent of the same name out of the way", () => {
    const db = createTestDb();
    newAgent(db, ENV_AGENT_NAME);
    syncEnvAgent(db, ENV);
    expect(listAgents(db).map((a) => a.name).sort()).toEqual([ENV_AGENT_NAME, `${ENV_AGENT_NAME} (renamed)`]);
    expect(getDefaultAgent(db)?.isEnv).toBe(true);
  });

  it("removes the env agent once HERMANO_AGENT_URL is unset, repointing its rules at the default and promoting an agent to default", () => {
    const db = createTestDb();
    const mine = newAgent(db, "mine");
    syncEnvAgent(db, ENV);
    const env = getDefaultAgent(db)!;
    createRule(db, { name: "r", matchers: { a: "b" }, enabled: true, agentId: env.id });

    syncEnvAgent(db, null);

    expect(listAgents(db).map((a) => a.id)).toEqual([mine.id]);
    expect(getDefaultAgent(db)?.id).toBe(mine.id);
    expect(ruleNamesUsingAgent(db, env.id)).toEqual([]);
  });

  it("does nothing without the env var and without an env agent", () => {
    const db = createTestDb();
    const mine = newAgent(db, "mine");
    syncEnvAgent(db, null);
    expect(getDefaultAgent(db)?.id).toBe(mine.id);
  });
});

describe("rulesWithoutAgentWarning", () => {
  const rule = (db: ReturnType<typeof createTestDb>, name: string, agentId: number | null = null) =>
    createRule(db, { name, matchers: {}, enabled: true, agentId });

  it("warns, naming the rules, when rules exist but there is no default agent", () => {
    const db = createTestDb();
    rule(db, "restarts");
    expect(rulesWithoutAgentWarning(db)).toContain('"restarts"');
  });

  it("stays quiet with no rules, or with a default agent", () => {
    const db = createTestDb();
    expect(rulesWithoutAgentWarning(db)).toBeNull();
    rule(db, "restarts");
    newAgent(db, "sre-bot");
    expect(rulesWithoutAgentWarning(db)).toBeNull();
  });

  it("doesn't count rules that a profile handles", () => {
    const db = createTestDb();
    createRule(db, { name: "disks", matchers: {}, enabled: true, agentId: null, profile: "sre" });
    expect(rulesWithoutAgentWarning(db)).toBeNull();
    rule(db, "restarts");
    expect(rulesWithoutAgentWarning(db)).toContain("1 delegation rule(s)");
    expect(rulesWithoutAgentWarning(db, "sre")).toBeNull();
  });
});
