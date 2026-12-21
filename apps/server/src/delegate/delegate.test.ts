import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../db/test-helpers.js";
import type { DelegationOutcome } from "@hermano/shared";
import { A2aClient, type A2aClientLike } from "../a2a/client.js";
import { FakeA2aServer, type FakeA2aServerOptions } from "../a2a/fake-server.js";
import { loadConfig } from "../config.js";
import { alerts, delegations, type AlertRow } from "../db/schema.js";
import { createRule } from "../rules/queries.js";
import { updateSettingsRow } from "../settings/queries.js";
import { createAgent, deleteAgent, NO_AUTH, type StoredAgentAuth } from "../agents/queries.js";
import { cancelDelegation, cancelDelegationWithEffectiveConfig, dispatch, dispatchWithEffectiveConfig, resumeRunningDelegations, startSweeper } from "./delegate.js";
import { getLatestDelegation, markDispatched, NoCancellableDelegationError, recordAgentReport } from "./queries.js";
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
    expect(onOutcome).not.toHaveBeenCalled();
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
    const sreAgent = addAgent(db, "sre-bot", sre, { authType: "bearer", bearerToken: "sre-key", headers: null });
    const dbAgent = addAgent(db, "db-bot", dbBot);
    const customAgent = addAgent(db, "custom", custom, { authType: "headers", bearerToken: null, headers: { "X-Api-Key": "k-1" } });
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
