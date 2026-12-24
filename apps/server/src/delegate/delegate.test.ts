import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../db/test-helpers.js";
import type { DelegationOutcome, HitlDecision } from "@hermano/shared";
import { A2aClient, type A2aClientLike } from "../a2a/client.js";
import { FakeA2aServer, type FakeA2aServerOptions } from "../a2a/fake-server.js";
import { FakeTokenEndpoint } from "../a2a/fake-token-endpoint.js";
import { loadConfig } from "../config.js";
import { alerts, delegations, type AlertRow } from "../db/schema.js";
import { createRule } from "../rules/queries.js";
import { updateSettingsRow } from "../settings/queries.js";
import { bearerAuth, createAgent, deleteAgent, headersAuth, NO_AUTH, oauthAuth, type StoredAgentAuth } from "../agents/queries.js";
import {
  approveAllRemaining,
  cancelAwaitingForResolvedAlerts,
  cancelDelegation,
  cancelDelegationWithEffectiveConfig,
  dispatch,
  dispatchWithEffectiveConfig,
  replyToDelegation,
  resumeRunningDelegations,
  submitDecision,
  startSweeper,
} from "./delegate.js";
import { getConversation, getDelegationConversation } from "./conversation.js";
import { InvalidDecisionError } from "../a2a/hitl.js";
import {
  DelegationNotFoundError,
  DelegationNotRunningError,
  getDelegation,
  getLatestDelegation,
  cancelRunningDelegation,
  enableYolo,
  markDispatched,
  markResumed,
  NoCancellableDelegationError,
  NoPendingRequestError,
  NotAwaitingInputError,
  recordAgentReport,
  ReplyDeliveryError,
} from "./queries.js";
const BASE_ENV = { HERMANO_DATABASE_PATH: "/data/hermano.sqlite3" };

type Db = ReturnType<typeof createTestDb>;

function createPendingAlert(db: Db, fingerprint: string): AlertRow {
  const now = new Date();
  const alert = db
    .insert(alerts)
    .values({
      fingerprint,
      alertName: "TestAlert",
      severity: "critical",
      labels: {},
      annotations: {},
      generatorUrl: "",
      startsAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
  db.insert(delegations)
    .values({
      alertId: alert.id,
      ruleSnapshot: { name: "manual" },
      state: "pending",
      delegatedAt: now,
      createdAt: now,
    })
    .run();
  return alert;
}

async function waitForOutcome(db: Db, alertId: number, want: DelegationOutcome, timeoutMs = 2000) {
  await vi.waitFor(
    () => {
      const latest = getLatestDelegation(db, alertId);
      expect(latest?.state).toBe("finished");
      expect(latest?.outcome).toBe(want);
    },
    { timeout: timeoutMs, interval: 10 },
  );
  return getLatestDelegation(db, alertId)!;
}

const servers: FakeA2aServer[] = [];

async function startAgent(options?: FakeA2aServerOptions): Promise<FakeA2aServer> {
  const server = await new FakeA2aServer(options).start();
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

function clientFor(agent: FakeA2aServer): A2aClient {
  return new A2aClient({ agentCardUrl: agent.agentCardUrl });
}

const FAST = { dispatchTimeoutMs: 5000, pollIntervalMs: 10 };

describe("dispatch", () => {
  it("sends the alert to the agent and records a finished task with no report as unreported, with the agent's last message", async () => {
    const agent = await startAgent();
    agent.workMs = 40;
    agent.reply = "restarted the pod";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    const onOutcome = vi.fn();

    dispatch(db, clientFor(agent), [alert], { ...FAST, onOutcome });

    const latest = await waitForOutcome(db, alert.id, "unreported");
    expect(latest.summary).toBe("restarted the pod");
    expect(latest.runId).toEqual(expect.any(String));
    expect(agent.received).toHaveLength(1);
    expect(agent.received[0]!.text).toContain("Alert: TestAlert");
    expect(onOutcome).toHaveBeenCalledWith(expect.objectContaining({ id: alert.id }), "unreported", "restarted the pod");
  });

  it("appends the fixed report footer, with the delegation's token, after the message body", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    const token = getLatestDelegation(db, alert.id)!.delegationToken!;

    dispatch(db, clientFor(agent), [alert], FAST);

    await waitForOutcome(db, alert.id, "unreported");
    const text = agent.received[0]!.text;
    expect(text.indexOf("Alert: TestAlert")).toBeLessThan(text.indexOf("report_outcome"));
    expect(text.trimEnd().split("\n")).toContain(`- delegation_token: ${token}`);
  });

  it("renders the Settings-page default template, with variables, before the fixed footer", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    updateSettingsRow(db, { messageTemplate: "Look at {{alertName}} ({{ruleName}}), fired {{timesFired}}x: {{dashboardUrl}} {{nope}}" });
    const alert = createPendingAlert(db, "fp1");
    const token = getLatestDelegation(db, alert.id)!.delegationToken!;

    dispatch(db, clientFor(agent), [alert], { ...FAST, publicUrl: "https://hermano.test" });

    await waitForOutcome(db, alert.id, "unreported");
    const text = agent.received[0]!.text;
    expect(text).toMatch(/^Look at TestAlert \(manual\), fired 0x: https:\/\/hermano\.test\/alerts\/\d+\n/);
    expect(text).toContain(`- delegation_token: ${token}`);
  });

  it("prefers the matching rule's template over the default, and the footer can't be templated away", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    updateSettingsRow(db, { messageTemplate: "DEFAULT {{alertName}}" });
    const rule = createRule(db, { name: "r", matchers: { a: "b" }, enabled: true, agentId: null, messageTemplate: "RULE {{alertName}}" });
    const alert = createPendingAlert(db, "fp1");
    db.update(delegations).set({ ruleId: rule.id, ruleSnapshot: { name: "r" } }).where(eq(delegations.alertId, alert.id)).run();

    dispatch(db, clientFor(agent), [alert], FAST);

    await waitForOutcome(db, alert.id, "unreported");
    const text = agent.received[0]!.text;
    expect(text.startsWith("RULE TestAlert\n")).toBe(true);
    expect(text).not.toContain("DEFAULT");
    expect(text).toContain("report_outcome");
  });

  it("uses the default template for a rule without an override", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    updateSettingsRow(db, { messageTemplate: "DEFAULT {{alertName}}" });
    const rule = createRule(db, { name: "r", matchers: { a: "b" }, enabled: true, agentId: null });
    const alert = createPendingAlert(db, "fp1");
    db.update(delegations).set({ ruleId: rule.id }).where(eq(delegations.alertId, alert.id)).run();

    dispatch(db, clientFor(agent), [alert], FAST);

    await waitForOutcome(db, alert.id, "unreported");
    expect(agent.received[0]!.text.startsWith("DEFAULT TestAlert\n")).toBe(true);
  });

  it("records a report made while the task is still running, keeps tracking the task and keeps the report when it ends", async () => {
    const agent = await startAgent();
    agent.workMs = 200;
    agent.reply = "the agent's closing words";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    const onOutcome = vi.fn();

    dispatch(db, clientFor(agent), [alert], { ...FAST, onOutcome });
    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("running"), { interval: 10 });
    recordAgentReport(db, getLatestDelegation(db, alert.id)!.delegationToken!, { outcome: "mitigated", summary: "scaled up" });

    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "running", outcome: "mitigated", summary: "scaled up" });
    const latest = await waitForOutcome(db, alert.id, "mitigated");
    expect(latest.summary).toBe("scaled up");
    expect(latest.completedAt).toBeInstanceOf(Date);
    expect(agent.canceledTaskIds).toEqual([]);
    expect(onOutcome).not.toHaveBeenCalled();
  });

  it("still cancels the task at the deadline after a report, and keeps the reported outcome", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");

    dispatch(db, clientFor(agent), [alert], { dispatchTimeoutMs: 150, pollIntervalMs: 10 });
    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("running"), { interval: 10 });
    recordAgentReport(db, getLatestDelegation(db, alert.id)!.delegationToken!, { outcome: "resolved", summary: "fixed" });

    const latest = await waitForOutcome(db, alert.id, "resolved");
    expect(latest.summary).toBe("fixed");
    expect(agent.canceledTaskIds).toEqual([latest.runId]);
  });

  it("marks the delegation running, with the task ID, while the task is in progress", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");

    dispatch(db, clientFor(agent), [alert], FAST);

    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("running"), { interval: 10 });
    expect(getLatestDelegation(db, alert.id)?.runId).toEqual(expect.any(String));
    expect(getLatestDelegation(db, alert.id)?.dispatchedAt).toBeInstanceOf(Date);
  });

  it("handles a task that is already finished in the send response without polling", async () => {
    const agent = await startAgent();
    agent.behavior = "already-complete";
    agent.reply = "nothing to do";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");

    dispatch(db, clientFor(agent), [alert], FAST);

    const latest = await waitForOutcome(db, alert.id, "unreported");
    expect(latest.summary).toBe("nothing to do");
    expect(agent.callsTo("GetTask")).toBe(0);
  });

  it.each([
    ["fail", "failed"],
    ["reject", "failed"],
  ] as const)("records a %s task without a report as %s, with the agent's message", async (behavior, outcome) => {
    const agent = await startAgent();
    agent.behavior = behavior;
    agent.reply = "could not do it";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    const onOutcome = vi.fn();

    dispatch(db, clientFor(agent), [alert], { ...FAST, onOutcome });

    const latest = await waitForOutcome(db, alert.id, outcome);
    expect(latest.summary).toBe("could not do it");
    expect(onOutcome).toHaveBeenCalledWith(expect.objectContaining({ id: alert.id }), outcome, "could not do it");
  });

  it("records a task canceled on the agent's side as cancelled", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");

    dispatch(db, clientFor(agent), [alert], FAST);
    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("running"), { interval: 10 });
    await clientFor(agent).cancelTask(getLatestDelegation(db, alert.id)!.runId!);

    await waitForOutcome(db, alert.id, "cancelled");
  });

  it("fails as dispatch_failed when the agent can't be reached", async () => {
    const agent = await startAgent();
    const client = clientFor(agent);
    await agent.stop();
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    const onOutcome = vi.fn();

    dispatch(db, client, [alert], { ...FAST, onOutcome });

    const latest = await waitForOutcome(db, alert.id, "dispatch_failed");
    expect(latest.summary).toBeTruthy();
    expect(onOutcome).toHaveBeenCalledOnce();
    expect(onOutcome).toHaveBeenCalledWith(expect.objectContaining({ id: alert.id }), "dispatch_failed", latest.summary);
  });

  it("fails as dispatch_failed, saying non-blocking send isn't supported, when the send doesn't return a task in time", async () => {
    const agent = await startAgent();
    agent.hangSend = true;
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");

    dispatch(db, clientFor(agent), [alert], { ...FAST, acceptTimeoutMs: 100 });

    const latest = await waitForOutcome(db, alert.id, "dispatch_failed");
    expect(latest.summary).toContain("non-blocking send");
    expect(latest.runId).toBeNull();
  });

  it("doesn't let a tracker that outlived its delegation close the alert's newer delegation", async () => {
    const agent = await startAgent();
    agent.workMs = 150;
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    const onOutcome = vi.fn();

    dispatch(db, clientFor(agent), [alert], { ...FAST, onOutcome });
    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("running"), { timeout: 2000, interval: 5 });
    const old = getLatestDelegation(db, alert.id)!;
    // The operator cancels and retries: a newer delegation of the same alert is now running.
    cancelRunningDelegation(db, alert.id, "cancelled by user");
    const now = new Date(Date.now() + 1000);
    const newer = db
      .insert(delegations)
      .values({ alertId: alert.id, ruleSnapshot: { name: "manual" }, state: "running", runId: "newer-task", delegatedAt: now, dispatchedAt: now, createdAt: now })
      .returning()
      .get();

    // The old task ends and its tracker reports back.
    await vi.waitFor(() => expect(agent.callsTo("GetTask")).toBeGreaterThan(0), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(getDelegation(db, newer.id)).toMatchObject({ state: "running", outcome: null });
    expect(getDelegation(db, old.id)).toMatchObject({ outcome: "cancelled" });
    expect(onOutcome).not.toHaveBeenCalled();
  });

  it("marks timed_out, cancels the task and invokes onOutcome once the dispatch deadline passes", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    const onOutcome = vi.fn();

    dispatch(db, clientFor(agent), [alert], { dispatchTimeoutMs: 100, pollIntervalMs: 10, onOutcome });

    const latest = await waitForOutcome(db, alert.id, "timed_out");
    expect(agent.canceledTaskIds).toEqual([latest.runId]);
    expect(onOutcome).toHaveBeenCalledWith(expect.objectContaining({ id: alert.id }), "timed_out", expect.any(String));
  });

  it("still records timed_out when the agent refuses to cancel the task", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    agent.cancelRefused = true;
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");

    dispatch(db, clientFor(agent), [alert], { dispatchTimeoutMs: 100, pollIntervalMs: 10 });

    await waitForOutcome(db, alert.id, "timed_out");
    expect(agent.callsTo("CancelTask")).toBe(1);
  });

  it("keeps polling through transient GetTask failures until the task ends", async () => {
    const agent = await startAgent();
    agent.workMs = 60;
    const real = clientFor(agent);
    let failures = 2;
    const flaky: A2aClientLike = {
      sendMessage: (text, ms) => real.sendMessage(text, ms),
      getTask: async (id) => {
        if (failures-- > 0) throw new Error("connection reset");
        return real.getTask(id);
      },
      replyToTask: (id, messageId, text, ms) => real.replyToTask(id, messageId, text, ms),
      cancelTask: (id) => real.cancelTask(id),
    };
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");

    dispatch(db, flaky, [alert], FAST);

    await waitForOutcome(db, alert.id, "unreported");
  });
});

describe("cancelDelegation", () => {
  /** An alert whose delegation is running a real task on agent, the way dispatch would have left it. */
  async function createRunningAlert(db: Db, agent: FakeA2aServer, fingerprint: string): Promise<AlertRow> {
    agent.behavior = "run-forever";
    const alert = createPendingAlert(db, fingerprint);
    const { taskId } = await clientFor(agent).sendMessage("hi", 2000);
    markDispatched(db, alert.id, taskId);
    return alert;
  }

  it("cancels the task and marks the delegation cancelled", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    const alert = await createRunningAlert(db, agent, "fp1");

    await cancelDelegation(db, clientFor(agent), alert.id);

    const latest = getLatestDelegation(db, alert.id);
    expect(agent.canceledTaskIds).toEqual([latest?.runId]);
    expect(latest?.outcome).toBe("cancelled");
    expect(latest?.summary).toBe("cancelled by user");
    expect(latest?.completedAt).toBeInstanceOf(Date);
  });

  it("still marks the delegation cancelled when the agent says the task is not cancelable", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    const alert = await createRunningAlert(db, agent, "fp1");
    agent.cancelRefused = true;

    await cancelDelegation(db, clientFor(agent), alert.id);

    expect(agent.callsTo("CancelTask")).toBe(1);
    expect(getLatestDelegation(db, alert.id)?.outcome).toBe("cancelled");
  });

  it("still marks the delegation cancelled when the agent is unreachable", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    const alert = await createRunningAlert(db, agent, "fp1");
    await agent.stop();

    await cancelDelegation(db, clientFor(agent), alert.id);

    expect(getLatestDelegation(db, alert.id)?.outcome).toBe("cancelled");
  });

  it("throws NoCancellableDelegationError and never calls the agent when there's no running delegation", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1"); // still "pending", never dispatched

    await expect(cancelDelegation(db, clientFor(agent), alert.id)).rejects.toBeInstanceOf(NoCancellableDelegationError);
    expect(agent.callsTo("CancelTask")).toBe(0);
    expect(getLatestDelegation(db, alert.id)?.state).toBe("pending");
  });

  it("throws NoCancellableDelegationError for an alert that was never delegated at all", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    const now = new Date();
    const alert = db
      .insert(alerts)
      .values({
        fingerprint: "fp2",
        alertName: "TestAlert",
        severity: "critical",
        labels: {},
        annotations: {},
        generatorUrl: "",
        startsAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();

    await expect(cancelDelegation(db, clientFor(agent), alert.id)).rejects.toBeInstanceOf(NoCancellableDelegationError);
  });
});

describe("startSweeper", () => {
  it("marks a stale dispatched delegation as timed_out on its next tick", async () => {
    const db = createTestDb();
    const now = new Date();
    const alert = db
      .insert(alerts)
      .values({
        fingerprint: "fp1",
        alertName: "TestAlert",
        severity: "critical",
        labels: {},
        annotations: {},
        generatorUrl: "",
        startsAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    db.insert(delegations)
      .values({
        alertId: alert.id,
        ruleSnapshot: { name: "manual" },
        state: "running",
        runId: "run-1",
        delegatedAt: new Date(now.getTime() - 3_600_000),
        dispatchedAt: new Date(now.getTime() - 3_600_000),
        createdAt: now,
      })
      .run();

    const config = loadConfig({ ...BASE_ENV, HERMANO_DISPATCH_TIMEOUT_MS: "60000" });
    const stop = startSweeper(db, config, { pendingGraceMs: 60_000, intervalMs: 20 });
    try {
      await waitForOutcome(db, alert.id, "timed_out");
    } finally {
      stop();
    }
  });
});

describe("startSweeper outcomes", () => {
  it("notifies the timed_out outcome once and cancels the task on the agent", async () => {
    const db = createTestDb();
    const now = new Date();
    const alert = db
      .insert(alerts)
      .values({ fingerprint: "fp1", alertName: "TestAlert", severity: "critical", labels: {}, annotations: {}, generatorUrl: "", startsAt: now, createdAt: now, updatedAt: now })
      .returning()
      .get();
    db.insert(delegations)
      .values({
        alertId: alert.id,
        ruleSnapshot: { name: "manual" },
        state: "running",
        runId: "run-1",
        delegatedAt: new Date(now.getTime() - 3_600_000),
        dispatchedAt: new Date(now.getTime() - 3_600_000),
        createdAt: now,
      })
      .run();
    const cancelTask = vi.fn(async () => {});
    const onOutcome = vi.fn();
    const client = { cancelTask } as unknown as A2aClientLike;

    const config = loadConfig({ ...BASE_ENV, HERMANO_DISPATCH_TIMEOUT_MS: "60000" });
    const stop = startSweeper(db, config, { pendingGraceMs: 60_000, intervalMs: 20, clientFor: () => client, onOutcome });
    try {
      await waitForOutcome(db, alert.id, "timed_out");
      await vi.waitFor(() => expect(cancelTask).toHaveBeenCalledWith("run-1"), { timeout: 2000 });
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      stop();
    }
    expect(onOutcome).toHaveBeenCalledOnce();
    expect(onOutcome).toHaveBeenCalledWith(expect.objectContaining({ id: alert.id }), "timed_out", expect.any(String));
    expect(cancelTask).toHaveBeenCalledOnce();
  });
});

describe("agent-aware dispatch", () => {
  /** Creates an agent pointed at a fake server, authenticated with whatever the test passes. */
  function addAgent(db: Db, name: string, server: FakeA2aServer, auth: StoredAgentAuth = NO_AUTH) {
    return createAgent(db, { name, cardUrl: server.agentCardUrl, ...auth });
  }

  /** A pending delegation already routed to an agent (null = none), as ingest would have left it. */
  function createRoutedAlert(db: Db, fingerprint: string, agent: { id: number; name: string } | null): AlertRow {
    const alert = createPendingAlert(db, fingerprint);
    db.update(delegations)
      .set({ agentId: agent?.id ?? null, ruleSnapshot: { name: "rule", ...(agent && { agent: agent.name }) } })
      .where(eq(delegations.alertId, alert.id))
      .run();
    return alert;
  }

  function headerOf(agent: FakeA2aServer, name: string): string | undefined {
    const header = agent.calls[0]?.headers[name];
    return typeof header === "string" ? header : undefined;
  }

  const fast = () => ({ HERMANO_POLL_INTERVAL_MS: "10" });

  it("sends each alert in one batch to its own agent, with that agent's own credentials", async () => {
    const sre = await startAgent({ token: "sre-key" });
    const dbBot = await startAgent();
    const custom = await startAgent();
    const db = createTestDb();
    const sreAgent = addAgent(db, "sre-bot", sre, bearerAuth("sre-key"));
    const dbAgent = addAgent(db, "db-bot", dbBot);
    const customAgent = addAgent(db, "custom", custom, headersAuth({ "X-Api-Key": "k-1" }));
    const a = createRoutedAlert(db, "fp-sre", sreAgent);
    const b = createRoutedAlert(db, "fp-db", dbAgent);
    const c = createRoutedAlert(db, "fp-custom", customAgent);

    dispatchWithEffectiveConfig(db, loadConfig({ ...BASE_ENV, ...fast() }), [a, b, c]);
    await waitForOutcome(db, a.id, "unreported");
    await waitForOutcome(db, b.id, "unreported");
    await waitForOutcome(db, c.id, "unreported");

    expect([sre, dbBot, custom].map((agent) => agent.received.length)).toEqual([1, 1, 1]);
    // Each agent gets only its own credential.
    expect(headerOf(sre, "authorization")).toBe("Bearer sre-key");
    expect(headerOf(dbBot, "authorization")).toBeUndefined();
    expect(headerOf(custom, "x-api-key")).toBe("k-1");
    expect(headerOf(custom, "authorization")).toBeUndefined();
  });

  describe("OAuth client-credentials agents", () => {
    const tokenEndpoints: FakeTokenEndpoint[] = [];
    afterEach(async () => {
      await Promise.all(tokenEndpoints.splice(0).map((t) => t.stop()));
    });
    async function oauthAgent(db: Db, server: FakeA2aServer, tokens: FakeTokenEndpoint, clientId: string) {
      tokenEndpoints.push(tokens);
      return addAgent(db, clientId, server, oauthAuth({ tokenUrl: tokens.url, clientId, clientSecret: "delegate-s3cret", scope: "a2a" }));
    }

    it("dispatches with a token fetched from the token endpoint", async () => {
      const tokens = await new FakeTokenEndpoint().start();
      const server = await startAgent({ acceptToken: (t) => t != null && tokens.issued.includes(t) });
      const db = createTestDb();
      const agent = await oauthAgent(db, server, tokens, "client-ok");
      const alert = createRoutedAlert(db, "fp-oauth", agent);

      dispatchWithEffectiveConfig(db, loadConfig({ ...BASE_ENV, ...fast() }), [alert]);
      await waitForOutcome(db, alert.id, "unreported");

      expect(headerOf(server, "authorization")).toBe("Bearer token-1");
      expect(tokens.requests.every((r) => r.form.get("client_id") === "client-ok")).toBe(true);
    });

    it("ends as dispatch_failed with the token endpoint's reason, never the secret", async () => {
      const tokens = await new FakeTokenEndpoint().start();
      tokens.failure = { status: 401, body: { error: "invalid_client" } };
      const server = await startAgent();
      const db = createTestDb();
      const agent = await oauthAgent(db, server, tokens, "client-bad");
      const alert = createRoutedAlert(db, "fp-oauth-bad", agent);

      dispatchWithEffectiveConfig(db, loadConfig({ ...BASE_ENV, ...fast() }), [alert]);

      const latest = await waitForOutcome(db, alert.id, "dispatch_failed");
      expect(latest.summary).toContain("OAuth token endpoint");
      expect(latest.summary).toContain("invalid_client");
      expect(JSON.stringify(latest)).not.toContain("delegate-s3cret");
      expect(server.received).toEqual([]);
    });
  });

  it("ends as dispatch_failed, 'no default agent configured', when the delegation has no agent", async () => {
    const db = createTestDb();
    const alert = createRoutedAlert(db, "fp1", null);

    dispatchWithEffectiveConfig(db, loadConfig(BASE_ENV), [alert]);

    const latest = await waitForOutcome(db, alert.id, "dispatch_failed");
    expect(latest.summary).toBe("no default agent configured");
  });

  it("fails the delegation — rather than falling back to the default agent — when its agent was deleted", async () => {
    const fallback = await startAgent();
    const db = createTestDb();
    addAgent(db, "default-bot", fallback);
    const agent = createAgent(db, { name: "sre-bot", cardUrl: "http://sre.test/card.json", ...NO_AUTH });
    const alert = createRoutedAlert(db, "fp1", agent);
    deleteAgent(db, agent.id);

    dispatchWithEffectiveConfig(db, loadConfig(BASE_ENV), [alert]);

    const latest = await waitForOutcome(db, alert.id, "dispatch_failed");
    expect(latest.summary).toContain('"sre-bot" no longer exists');
    expect(fallback.calls).toHaveLength(0);
  });

  it("cancels on the agent the task was dispatched to, not the current default", async () => {
    const sre = await startAgent();
    const fallback = await startAgent();
    sre.behavior = "run-forever";
    const db = createTestDb();
    addAgent(db, "default-bot", fallback);
    const agent = addAgent(db, "sre-bot", sre);
    const alert = createRoutedAlert(db, "fp1", agent);
    const { taskId } = await clientFor(sre).sendMessage("hi", 2000);
    markDispatched(db, alert.id, taskId);

    await cancelDelegationWithEffectiveConfig(db, alert.id);

    expect(sre.canceledTaskIds).toEqual([taskId]);
    expect(fallback.callsTo("CancelTask")).toBe(0);
    expect(getLatestDelegation(db, alert.id)?.outcome).toBe("cancelled");
  });

  it("still marks a task cancelled when its agent was deleted, without calling any agent", async () => {
    const fallback = await startAgent();
    const db = createTestDb();
    addAgent(db, "default-bot", fallback);
    const agent = createAgent(db, { name: "sre-bot", cardUrl: "http://sre.test/card.json", ...NO_AUTH });
    const alert = createRoutedAlert(db, "fp1", agent);
    markDispatched(db, alert.id, "task-1");
    deleteAgent(db, agent.id);

    await cancelDelegationWithEffectiveConfig(db, alert.id);

    expect(fallback.calls).toHaveLength(0);
    expect(getLatestDelegation(db, alert.id)?.outcome).toBe("cancelled");
  });
});

describe("resumeRunningDelegations", () => {
  const config = () => loadConfig({ ...BASE_ENV, HERMANO_POLL_INTERVAL_MS: "10", HERMANO_DISPATCH_TIMEOUT_MS: "5000" });

  /** A delegation left "running" by a previous process: its task is on the agent, nothing is polling it. */
  async function leaveRunning(db: Db, agent: FakeA2aServer, fingerprint: string, dispatchedAgoMs = 0) {
    const sent = await clientFor(agent).sendMessage("alert", 2000);
    const alert = createPendingAlert(db, fingerprint);
    const registered = createAgent(db, { name: `agent-${fingerprint}`, cardUrl: agent.agentCardUrl, ...NO_AUTH });
    db.update(delegations)
      .set({
        agentId: registered.id,
        ruleSnapshot: { name: "rule", agent: registered.name },
        state: "running",
        runId: sent.taskId,
        dispatchedAt: new Date(Date.now() - dispatchedAgoMs),
      })
      .where(eq(delegations.alertId, alert.id))
      .run();
    return { alert, registered, taskId: sent.taskId };
  }

  it("resumes polling a running task and records its outcome once it ends", async () => {
    const agent = await startAgent();
    agent.workMs = 150;
    agent.reply = "finished after the restart";
    const db = createTestDb();
    const { alert } = await leaveRunning(db, agent, "fp1");

    resumeRunningDelegations(db, config());

    const latest = await waitForOutcome(db, alert.id, "unreported");
    expect(latest.summary).toBe("finished after the restart");
    expect(agent.callsTo("SendMessage")).toBe(1);
  });

  it("keeps a reported outcome when the resumed task ends", async () => {
    const agent = await startAgent();
    agent.workMs = 100;
    const db = createTestDb();
    const { alert } = await leaveRunning(db, agent, "fp1");
    recordAgentReport(db, getLatestDelegation(db, alert.id)!.delegationToken!, { outcome: "mitigated", summary: "scaled up" });

    resumeRunningDelegations(db, config());

    const latest = await waitForOutcome(db, alert.id, "mitigated");
    expect(latest.summary).toBe("scaled up");
  });

  it("keeps the original deadline: a task already past it is cancelled and timed out", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    const db = createTestDb();
    const { alert, taskId } = await leaveRunning(db, agent, "fp1", 10_000);

    resumeRunningDelegations(db, loadConfig({ ...BASE_ENV, HERMANO_POLL_INTERVAL_MS: "10", HERMANO_DISPATCH_TIMEOUT_MS: "1000" }));

    await waitForOutcome(db, alert.id, "timed_out");
    expect(agent.canceledTaskIds).toEqual([taskId]);
  });

  it("uses the delegation's own dispatch timeout over the global one", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    const db = createTestDb();
    const { alert, taskId } = await leaveRunning(db, agent, "fp1", 10_000);
    const row = getLatestDelegation(db, alert.id)!;
    db.update(delegations).set({ ruleSnapshot: { ...row.ruleSnapshot, dispatchTimeoutMs: 1_000 } }).where(eq(delegations.id, row.id)).run();

    // The global timeout (an hour) hasn't passed, the rule's second has.
    resumeRunningDelegations(db, loadConfig({ ...BASE_ENV, HERMANO_POLL_INTERVAL_MS: "10", HERMANO_DISPATCH_TIMEOUT_MS: "3600000" }));

    await waitForOutcome(db, alert.id, "timed_out");
    expect(agent.canceledTaskIds).toEqual([taskId]);
  });

  it("fails the delegation when the agent no longer knows the task", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    const { alert } = await leaveRunning(db, agent, "fp1");
    db.update(delegations).set({ runId: "forgotten-task" }).where(eq(delegations.alertId, alert.id)).run();

    resumeRunningDelegations(db, config());

    const latest = await waitForOutcome(db, alert.id, "failed");
    expect(latest.summary).toContain("no longer knows this task");
  });

  it("fails the delegation when its agent was deleted", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    const db = createTestDb();
    const { alert, registered } = await leaveRunning(db, agent, "fp1");
    deleteAgent(db, registered.id);

    resumeRunningDelegations(db, config());

    const latest = await waitForOutcome(db, alert.id, "failed");
    expect(latest.summary).toContain("no longer exists");
    expect(agent.callsTo("GetTask")).toBe(0);
  });

  it("leaves a pending delegation, with no task, alone", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");

    resumeRunningDelegations(db, config());
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "pending", outcome: null });
    expect(agent.calls).toEqual([]);
  });
});

describe("awaiting input", () => {
  async function waitForState(db: Db, alertId: number, want: "running" | "awaiting_input") {
    await vi.waitFor(() => expect(getLatestDelegation(db, alertId)?.state).toBe(want), { timeout: 2000, interval: 10 });
    return getLatestDelegation(db, alertId)!;
  }

  /** Dispatches an alert to an agent that asks a question, and waits for the delegation to be awaiting input. */
  async function dispatchUntilAsked(behavior: "input-required" | "auth-required" = "input-required", opts: Partial<Parameters<typeof dispatch>[3]> = {}) {
    const agent = await startAgent();
    agent.behavior = behavior;
    agent.question = "Should I restart the database? See https://runbook.example.com/db";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    const onAwaitingInput = vi.fn();
    const onOutcome = vi.fn();
    dispatch(db, clientFor(agent), [alert], { ...FAST, onAwaitingInput, onOutcome, ...opts });
    const delegation = await waitForState(db, alert.id, "awaiting_input");
    return { agent, db, alert, delegation, onAwaitingInput, onOutcome };
  }

  it.each(["input-required", "auth-required"] as const)("moves the delegation to awaiting_input on %s and notifies with the agent's question", async (behavior) => {
    const { db, alert, delegation, onAwaitingInput } = await dispatchUntilAsked(behavior);

    expect(delegation).toMatchObject({ state: "awaiting_input", outcome: null, awaitingSince: expect.any(Date) });
    expect(onAwaitingInput).toHaveBeenCalledOnce();
    expect(onAwaitingInput).toHaveBeenCalledWith(expect.objectContaining({ id: alert.id }), delegation.id, "Should I restart the database? See https://runbook.example.com/db");
    expect(getConversation(db, delegation.id).at(-1)).toMatchObject({ role: "agent", parts: [{ type: "text", text: expect.stringContaining("restart the database") }] });
  });

  it("notifies once per question, however often the task is polled", async () => {
    const { onAwaitingInput } = await dispatchUntilAsked();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(onAwaitingInput).toHaveBeenCalledOnce();
  });

  it("sends a reply on the same task and context, records who sent it and returns the delegation to running, then completes", async () => {
    const { agent, db, alert, delegation, onAwaitingInput } = await dispatchUntilAsked();
    agent.reply = "restarted it";

    await replyToDelegation(db, clientFor(agent), delegation.id, "Yes, go ahead", "Ada");

    expect(agent.received).toHaveLength(2);
    expect(agent.received[1]).toMatchObject({ text: "Yes, go ahead", taskId: delegation.runId, contextId: agent.received[0]!.contextId });
    const done = await waitForOutcome(db, alert.id, "unreported");
    expect(done.summary).toBe("restarted it");
    // Its own question, answered, doesn't count as another one.
    expect(onAwaitingInput).toHaveBeenCalledOnce();

    const replies = getConversation(db, delegation.id).filter((entry) => entry.kind === "reply");
    expect(replies).toMatchObject([{ role: "user", author: "Ada", parts: [{ type: "text", text: "Yes, go ahead" }] }]);
  });

  it("is running again right after the reply", async () => {
    const { agent, db, alert, delegation } = await dispatchUntilAsked();
    agent.workMs = 200;

    await replyToDelegation(db, clientFor(agent), delegation.id, "go", "Ada");

    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "running", awaitingSince: null });
    await waitForOutcome(db, alert.id, "unreported");
  });

  it("refuses a reply to a delegation that isn't awaiting input, and keeps waiting when the agent can't take it", async () => {
    const { agent, db, alert, delegation } = await dispatchUntilAsked();
    const unreachable = new A2aClient({ agentCardUrl: "http://127.0.0.1:1/card.json" });

    await expect(replyToDelegation(db, unreachable, delegation.id, "go", "Ada")).rejects.toBeInstanceOf(ReplyDeliveryError);
    expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input");
    expect(getConversation(db, delegation.id).filter((entry) => entry.kind === "reply")).toEqual([]);

    await replyToDelegation(db, clientFor(agent), delegation.id, "go", "Ada");
    await expect(replyToDelegation(db, clientFor(agent), delegation.id, "again", "Ada")).rejects.toBeInstanceOf(NotAwaitingInputError);
    await waitForOutcome(db, alert.id, "unreported");
  });

  it("doesn't count the time spent waiting towards the dispatch timeout", async () => {
    const { agent, db, alert, delegation } = await dispatchUntilAsked("input-required", { dispatchTimeoutMs: 250 });
    agent.workMs = 30;

    // Longer than the whole dispatch timeout.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input");
    await replyToDelegation(db, clientFor(agent), delegation.id, "go", "Ada");

    await waitForOutcome(db, alert.id, "unreported");
    expect(getLatestDelegation(db, alert.id)!.dispatchPausedMs).toBeGreaterThanOrEqual(300);
  });

  it("still applies the dispatch timeout to the time spent running after the reply", async () => {
    const { agent, db, alert, delegation } = await dispatchUntilAsked("input-required", { dispatchTimeoutMs: 250 });
    agent.workMs = 2000;

    await new Promise((resolve) => setTimeout(resolve, 300));
    await replyToDelegation(db, clientFor(agent), delegation.id, "go", "Ada");

    await waitForOutcome(db, alert.id, "timed_out");
    expect(agent.canceledTaskIds).toEqual([delegation.runId]);
  });

  it("cancels the task and records timed_out when the awaiting-input timeout expires", async () => {
    const { agent, db, alert, delegation, onOutcome } = await dispatchUntilAsked("input-required", { awaitingInputTimeoutMs: 150 });

    const done = await waitForOutcome(db, alert.id, "timed_out");

    expect(done.summary).toContain("waiting for input");
    expect(agent.canceledTaskIds).toEqual([delegation.runId]);
    expect(onOutcome).toHaveBeenCalledWith(expect.objectContaining({ id: alert.id }), "timed_out", expect.any(String));
  });

  describe("when the alert resolves", () => {
    it("cancels a delegation that's waiting, with the outcome cancelled, and cancels the task", async () => {
      const { agent, db, alert, delegation } = await dispatchUntilAsked();
      const registered = createAgent(db, { name: "agent-resolve", cardUrl: agent.agentCardUrl, ...NO_AUTH });
      db.update(delegations).set({ agentId: registered.id }).where(eq(delegations.id, delegation.id)).run();

      await cancelAwaitingForResolvedAlerts(db, loadConfig(BASE_ENV), [alert]);

      expect(getLatestDelegation(db, alert.id)).toMatchObject({
        state: "finished",
        outcome: "cancelled",
        summary: "alert resolved before input was given",
      });
      expect(agent.canceledTaskIds).toEqual([delegation.runId]);
    });

    it("leaves a running delegation alone", async () => {
      const agent = await startAgent();
      agent.behavior = "run-forever";
      const db = createTestDb();
      const alert = createPendingAlert(db, "fp1");
      dispatch(db, clientFor(agent), [alert], FAST);
      await waitForState(db, alert.id, "running");

      await cancelAwaitingForResolvedAlerts(db, loadConfig(BASE_ENV), [alert]);

      expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "running", outcome: null });
      expect(agent.canceledTaskIds).toEqual([]);
    });

    it("keeps an outcome the agent already reported", async () => {
      const { db, alert, delegation } = await dispatchUntilAsked();
      recordAgentReport(db, delegation.delegationToken!, { outcome: "needs_human", summary: "can't tell" });

      await cancelAwaitingForResolvedAlerts(db, loadConfig(BASE_ENV), [alert]);

      expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "finished", outcome: "needs_human", summary: "can't tell" });
    });
  });

  it("lets the operator cancel a delegation that's waiting", async () => {
    const { agent, db, alert } = await dispatchUntilAsked();

    await cancelDelegation(db, clientFor(agent), alert.id);

    expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "finished", outcome: "cancelled" });
  });

  describe("after a restart", () => {
    const config = (extra: Record<string, string> = {}) =>
      loadConfig({ ...BASE_ENV, HERMANO_POLL_INTERVAL_MS: "10", HERMANO_DISPATCH_TIMEOUT_MS: "5000", ...extra });

    /** The first process asked and was stopped: the delegation is awaiting input in the database, the task waiting on the agent. */
    async function leaveAwaiting(awaitingAgoMs = 0) {
      const { agent, db, alert, delegation } = await dispatchUntilAsked("input-required", { dispatchTimeoutMs: 600_000, awaitingInputTimeoutMs: 600_000 });
      // The old tracker is still polling in this process; a stopped one is simulated by pointing the row at a new agent record.
      const registered = createAgent(db, { name: "agent-restart", cardUrl: agent.agentCardUrl, ...NO_AUTH });
      db.update(delegations)
        .set({ agentId: registered.id, ruleSnapshot: { name: "rule", agent: registered.name }, awaitingSince: new Date(Date.now() - awaitingAgoMs) })
        .where(eq(delegations.id, delegation.id))
        .run();
      return { agent, db, alert, delegation };
    }

    it("resumes tracking a delegation awaiting input, so a reply still completes it", async () => {
      const { agent, db, alert, delegation } = await leaveAwaiting();
      agent.reply = "done after restart";
      resumeRunningDelegations(db, config());

      await replyToDelegation(db, clientFor(agent), delegation.id, "go", "Ada");

      expect((await waitForOutcome(db, alert.id, "unreported")).summary).toBe("done after restart");
    });

    it("applies the awaiting-input deadline from when it started waiting", async () => {
      const { agent, db, alert, delegation } = await leaveAwaiting(10_000);

      resumeRunningDelegations(db, config({ HERMANO_AWAITING_INPUT_TIMEOUT_MS: "1000" }));

      await waitForOutcome(db, alert.id, "timed_out");
      expect(agent.canceledTaskIds).toContain(delegation.runId);
    });

    it("uses the delegation's own awaiting-input timeout over the global one", async () => {
      const { agent, db, alert, delegation } = await leaveAwaiting(10_000);
      const row = getLatestDelegation(db, alert.id)!;
      db.update(delegations).set({ ruleSnapshot: { ...row.ruleSnapshot, awaitingInputTimeoutMs: 1_000 } }).where(eq(delegations.id, row.id)).run();

      resumeRunningDelegations(db, config({ HERMANO_AWAITING_INPUT_TIMEOUT_MS: "3600000" }));

      await waitForOutcome(db, alert.id, "timed_out");
      expect(agent.canceledTaskIds).toContain(delegation.runId);
    });

    it("fails a delegation awaiting input whose agent was deleted", async () => {
      const { db, alert, delegation } = await leaveAwaiting();
      deleteAgent(db, getLatestDelegation(db, alert.id)!.agentId!);

      resumeRunningDelegations(db, config());

      const latest = await waitForOutcome(db, alert.id, "failed");
      expect(latest.summary).toContain("no longer exists");
      expect(delegation.state).toBe("awaiting_input");
    });
  });

  it("the sweeper times out a delegation that's waited too long for input", async () => {
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    db.update(delegations)
      .set({ state: "awaiting_input", runId: "run-1", dispatchedAt: new Date(), awaitingSince: new Date(Date.now() - 3_600_000) })
      .where(eq(delegations.alertId, alert.id))
      .run();

    const stop = startSweeper(db, loadConfig({ ...BASE_ENV, HERMANO_AWAITING_INPUT_TIMEOUT_MS: "60000" }), { intervalMs: 20 });
    try {
      await waitForOutcome(db, alert.id, "timed_out");
    } finally {
      stop();
    }
  });
});

describe("human-in-the-loop requests", () => {
  async function dispatchUntilRequested(behavior: "tool-approval" | "ask-user" | "sign-in", options?: FakeA2aServerOptions) {
    const agent = await startAgent(options);
    agent.behavior = behavior;
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    dispatch(db, clientFor(agent), [alert], FAST);
    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input"), { timeout: 2000, interval: 10 });
    return { agent, db, alert, delegation: getLatestDelegation(db, alert.id)! };
  }

  it("shows the agent's request in the conversation", async () => {
    const { db, delegation } = await dispatchUntilRequested("tool-approval");

    expect(getConversation(db, delegation.id).at(-1)).toMatchObject({
      role: "agent",
      parts: expect.arrayContaining([{ type: "approval_request", tools: [{ id: "approval-1", name: "restart_pod", args: { pod: "db-0" } }] }]),
    });
  });

  it("decides every requested tool call, with a reason for a rejection, and records the decision with its author", async () => {
    const agent = await startAgent();
    agent.behavior = "tool-approval";
    agent.hitlTools = [
      { id: "a1", name: "restart_pod", args: { pod: "db-0" } },
      { id: "a2", name: "delete_pvc", args: { name: "data" } },
    ];
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    dispatch(db, clientFor(agent), [alert], FAST);
    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input"), { timeout: 2000, interval: 10 });
    const delegation = getLatestDelegation(db, alert.id)!;

    await submitDecision(
      db,
      clientFor(agent),
      delegation.id,
      {
        type: "tool_approval",
        decisions: [
          { id: "a1", approved: true },
          { id: "a2", approved: false, reason: "not the data volume" },
        ],
      },
      "Ada",
    );

    expect(agent.received.at(-1)).toMatchObject({
      taskId: delegation.runId,
      hitl: {
        type: "tool_approval_response",
        approvals: [
          { id: "a1", approved: true },
          { id: "a2", approved: false, rejection_reason: "not the data volume" },
        ],
      },
    });
    await waitForOutcome(db, alert.id, "unreported");
    const decisions = getConversation(db, delegation.id).filter((entry) => entry.kind === "decision");
    expect(decisions).toMatchObject([{ role: "user", author: "Ada", parts: [{ type: "text", text: "Approved: restart_pod\nRejected: delete_pvc\nReason: not the data volume" }] }]);
  });

  it("refuses an incomplete or mismatched decision without contacting the agent, leaving the request answerable", async () => {
    const { agent, db, delegation } = await dispatchUntilRequested("tool-approval");

    await expect(submitDecision(db, clientFor(agent), delegation.id, { type: "tool_approval", decisions: [] }, "Ada")).rejects.toBeInstanceOf(InvalidDecisionError);
    await expect(submitDecision(db, clientFor(agent), delegation.id, { type: "tool_approval", decisions: [{ id: "nope", approved: true }] }, "Ada")).rejects.toBeInstanceOf(InvalidDecisionError);
    await expect(submitDecision(db, clientFor(agent), delegation.id, { type: "ask_user", answers: [["x"]] }, "Ada")).rejects.toBeInstanceOf(InvalidDecisionError);

    expect(agent.received).toHaveLength(1);
    expect(getLatestDelegation(db, delegation.alertId)?.state).toBe("awaiting_input");
  });

  it("answers every question, in order", async () => {
    const { agent, db, alert, delegation } = await dispatchUntilRequested("ask-user");
    const pending = () => getDelegationConversation(db, delegation.id)!.pendingRequests;
    expect(pending()).toMatchObject([{ type: "question_request", id: "question-1" }]);
    await expect(submitDecision(db, clientFor(agent), delegation.id, { type: "ask_user", id: "question-0", answers: [["staging"]] }, "Ada")).rejects.toBeInstanceOf(InvalidDecisionError);
    await expect(submitDecision(db, clientFor(agent), delegation.id, { type: "ask_user", answers: [] }, "Ada")).rejects.toBeInstanceOf(InvalidDecisionError);
    await expect(submitDecision(db, clientFor(agent), delegation.id, { type: "ask_user", answers: [["staging", "production"]] }, "Ada")).rejects.toBeInstanceOf(InvalidDecisionError);

    await submitDecision(db, clientFor(agent), delegation.id, { type: "ask_user", answers: [["staging"]] }, "Ada");

    expect(agent.received.at(-1)?.hitl).toEqual({ type: "ask_user_response", id: "question-1", answers: [{ answer: ["staging"] }] });
    expect(pending()).toEqual([]);
    await waitForOutcome(db, alert.id, "unreported");
    expect(getConversation(db, delegation.id).filter((e) => e.kind === "decision")).toMatchObject([{ author: "Ada", parts: [{ type: "text", text: "staging" }] }]);
  });

  it.each([
    ["continue", "accept"],
    ["decline", "decline"],
  ] as const)("answers a sign-in request with %s", async (action, wire) => {
    const { agent, db, alert, delegation } = await dispatchUntilRequested("sign-in");
    expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input");

    await submitDecision(db, clientFor(agent), delegation.id, { type: "sign_in", action }, "Ada");

    expect(agent.received.at(-1)?.hitl).toEqual({ type: "url_elicitation_response", id: "signin-1", action: wire });
    await waitForOutcome(db, alert.id, "unreported");
  });

  it("keeps the request answerable when the agent rejects the decision, and reports why", async () => {
    const { agent, db, alert, delegation } = await dispatchUntilRequested("tool-approval");
    agent.rejectNextDecision = "tool approval response contains unknown or duplicate ID";
    const decision: HitlDecision = { type: "tool_approval", decisions: [{ id: "approval-1", approved: true }] };

    await expect(submitDecision(db, clientFor(agent), delegation.id, decision, "Ada")).rejects.toThrow(/unknown or duplicate ID/);
    expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input");
    expect(getConversation(db, delegation.id).filter((e) => e.kind === "decision")).toEqual([]);

    await submitDecision(db, clientFor(agent), delegation.id, decision, "Ada");
    await waitForOutcome(db, alert.id, "unreported");
  });

  it("refuses a decision when the agent only asked in prose, and for an agent that doesn't advertise the extension", async () => {
    const { agent, db, delegation } = await dispatchUntilRequested("tool-approval", { hitl: false });
    await expect(submitDecision(db, clientFor(agent), delegation.id, { type: "tool_approval", decisions: [{ id: "approval-1", approved: true }] }, "Ada")).rejects.toBeInstanceOf(NoPendingRequestError);

    // The generic text reply still works.
    await replyToDelegation(db, clientFor(agent), delegation.id, "yes", "Ada");
  });

  it("refuses a second decision on a request already answered", async () => {
    const { agent, db, delegation } = await dispatchUntilRequested("sign-in");
    await submitDecision(db, clientFor(agent), delegation.id, { type: "sign_in", action: "continue" }, "Ada");

    await expect(submitDecision(db, clientFor(agent), delegation.id, { type: "sign_in", action: "continue" }, "Ada")).rejects.toBeInstanceOf(NotAwaitingInputError);
  });
});

describe("yolo mode", () => {
  /** Dispatches an alert whose delegation was created with the given rule snapshot (and yoloBy). */
  async function dispatchWith(
    behavior: "tool-approval" | "ask-user" | "sign-in",
    delegationValues: { ruleSnapshot?: { name: string; yolo?: boolean }; yoloBy?: string } = {},
    opts: Partial<Parameters<typeof dispatch>[3]> = {},
  ) {
    const agent = await startAgent();
    agent.behavior = behavior;
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    if (Object.keys(delegationValues).length > 0) db.update(delegations).set(delegationValues).where(eq(delegations.alertId, alert.id)).run();
    const onAwaitingInput = vi.fn();
    dispatch(db, clientFor(agent), [alert], { ...FAST, onAwaitingInput, ...opts });
    return { agent, db, alert, onAwaitingInput };
  }

  const approvals = (db: Db, delegationId: number) => getConversation(db, delegationId).filter((entry) => entry.kind === "decision");

  it.each([
    ["a rule", { ruleSnapshot: { name: "restarts", yolo: true } }, 'auto-approve (rule "restarts")'],
    ["a manual delegation", { ruleSnapshot: { name: "manual", yolo: true } }, "auto-approve (manual delegation)"],
    ["a user mid-run", { yoloBy: "Ada" }, "auto-approve (turned on by Ada)"],
  ])("approves tool approvals on its own when %s turned it on, logging who", async (_source, values, author) => {
    const { agent, db, alert, onAwaitingInput } = await dispatchWith("tool-approval", values);

    await waitForOutcome(db, alert.id, "unreported");
    const delegation = getLatestDelegation(db, alert.id)!;
    expect(agent.received.at(-1)).toMatchObject({ hitl: { type: "tool_approval_response", approvals: [{ id: "approval-1", approved: true }] } });
    expect(approvals(db, delegation.id)).toMatchObject([{ role: "user", author, parts: [{ type: "text", text: "Approved: restart_pod" }] }]);
    expect(onAwaitingInput).not.toHaveBeenCalled();
    expect(delegation.awaitingSince).toBeNull();
  });

  it("leaves tool approvals to a human when yolo is off", async () => {
    const { agent, db, alert, onAwaitingInput } = await dispatchWith("tool-approval");

    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input"), { timeout: 2000, interval: 10 });
    expect(onAwaitingInput).toHaveBeenCalledOnce();
    expect(agent.received).toHaveLength(1);
  });

  it.each(["ask-user", "sign-in"] as const)("still sends a %s request to a human", async (behavior) => {
    const { agent, db, alert, onAwaitingInput } = await dispatchWith(behavior, { ruleSnapshot: { name: "restarts", yolo: true } });

    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input"), { timeout: 2000, interval: 10 });
    expect(onAwaitingInput).toHaveBeenCalledOnce();
    expect(agent.received).toHaveLength(1);
    expect(approvals(db, getLatestDelegation(db, alert.id)!.id)).toEqual([]);
  });

  it("still sends a tool approval that needs a sign-in to a human", async () => {
    const agent = await startAgent();
    agent.behavior = "tool-approval";
    agent.hitlTools = [{ id: "a1", name: "open_pr", args: {}, url_elicitation: { server: "github-mcp", url: "https://example.com/oauth/start" } }];
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    db.update(delegations).set({ yoloBy: "Ada" }).where(eq(delegations.alertId, alert.id)).run();
    dispatch(db, clientFor(agent), [alert], FAST);

    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input"), { timeout: 2000, interval: 10 });
    expect(agent.received).toHaveLength(1);
  });

  it("falls back to a human when the automatic approval can't be delivered, and retries it on a later poll", async () => {
    const { agent, db, alert, onAwaitingInput } = await dispatchWith("tool-approval", { yoloBy: "Ada" });
    agent.rejectNextDecision = "nope";

    await vi.waitFor(() => expect(onAwaitingInput).toHaveBeenCalledOnce(), { timeout: 2000, interval: 5 });
    // The failed attempt doesn't block the next one: the same question is approved once the agent accepts it.
    const delegation = await waitForOutcome(db, alert.id, "unreported");
    expect(approvals(db, delegation.id)).toMatchObject([{ author: "auto-approve (turned on by Ada)" }]);
    expect(onAwaitingInput).toHaveBeenCalledOnce();
  });

  it("approves a tool approval once, however often it is polled while the approval is on its way", async () => {
    const { agent, db, alert } = await dispatchWith("tool-approval", { yoloBy: "Ada" }, { pollIntervalMs: 1 });

    await waitForOutcome(db, alert.id, "unreported");
    expect(agent.received.filter((m) => m.hitl)).toHaveLength(1);
  });

  describe("approveAllRemaining", () => {
    it("approves the pending request as the user and turns yolo on for the rest of the run", async () => {
      // A slow poll keeps the tracker from approving it first.
      const { agent, db, alert } = await dispatchWith("tool-approval", {}, { pollIntervalMs: 60_000 });
      await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input"), { timeout: 2000, interval: 10 });
      const delegation = getLatestDelegation(db, alert.id)!;

      await approveAllRemaining(db, clientFor(agent), delegation.id, "Ada");

      expect(agent.received.at(-1)).toMatchObject({ hitl: { type: "tool_approval_response", approvals: [{ id: "approval-1", approved: true }] } });
      expect(approvals(db, delegation.id)).toMatchObject([{ author: "Ada" }]);
      expect(getDelegation(db, delegation.id)).toMatchObject({ yoloBy: "Ada" });
    });

    it("approves the pending request even when the delegation shows as running", async () => {
      // A slow poll keeps the tracker out of the way: it's approveAllRemaining that has to approve.
      const { agent, db, alert } = await dispatchWith("tool-approval", {}, { pollIntervalMs: 60_000 });
      await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input"), { timeout: 2000, interval: 10 });
      const delegation = getLatestDelegation(db, alert.id)!;
      markResumed(db, delegation.id);

      await approveAllRemaining(db, clientFor(agent), delegation.id, "Ada");

      expect(agent.received.at(-1)).toMatchObject({ hitl: { type: "tool_approval_response" } });
      expect(approvals(db, delegation.id)).toMatchObject([{ author: "Ada" }]);
    });

    it("has the tracker approve a request it already saw once yolo is turned on", async () => {
      const { db, alert } = await dispatchWith("tool-approval");
      await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input"), { timeout: 2000, interval: 10 });

      enableYolo(db, getLatestDelegation(db, alert.id)!.id, "Ada");

      const delegation = await waitForOutcome(db, alert.id, "unreported");
      expect(approvals(db, delegation.id)).toMatchObject([{ author: "auto-approve (turned on by Ada)" }]);
    });

    it("turns yolo on without approving when the agent is waiting on a question", async () => {
      const { agent, db, alert } = await dispatchWith("ask-user");
      await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("awaiting_input"), { timeout: 2000, interval: 10 });
      const delegation = getLatestDelegation(db, alert.id)!;

      await approveAllRemaining(db, clientFor(agent), delegation.id, "Ada");

      expect(agent.received).toHaveLength(1);
      expect(getLatestDelegation(db, alert.id)).toMatchObject({ state: "awaiting_input", yoloBy: "Ada" });
    });

    it("refuses a delegation that isn't running or waiting, and an unknown one", async () => {
      const { agent, db, alert } = await dispatchWith("tool-approval", { yoloBy: "Ada" });
      const delegation = await waitForOutcome(db, alert.id, "unreported");

      await expect(approveAllRemaining(db, clientFor(agent), delegation.id, "Ada")).rejects.toBeInstanceOf(DelegationNotRunningError);
      await expect(approveAllRemaining(db, clientFor(agent), 999, "Ada")).rejects.toBeInstanceOf(DelegationNotFoundError);
    });
  });
});
