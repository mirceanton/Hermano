import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../db/test-helpers.js";
import type { DelegationOutcome } from "@hermano/shared";
import { A2aClient, type A2aClientLike } from "../a2a/client.js";
import { FakeA2aServer, type FakeA2aServerOptions } from "../a2a/fake-server.js";
import { loadConfig } from "../config.js";
import { alerts, delegations, type AlertRow } from "../db/schema.js";
import { createProfile, deleteProfile } from "../profiles/queries.js";
import { updateSettingsRow } from "../settings/queries.js";
import { cancelDelegation, cancelDelegationWithEffectiveConfig, dispatch, dispatchWithEffectiveConfig, startSweeper } from "./delegate.js";
import { getLatestDelegation, markDispatched, NoCancellableDelegationError } from "./queries.js";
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

  it("fails as dispatch_failed, without invoking onOutcome, when the agent isn't configured", async () => {
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    const onOutcome = vi.fn();

    dispatch(db, new A2aClient({ agentCardUrl: "" }), [alert], { ...FAST, onOutcome });

    const latest = await waitForOutcome(db, alert.id, "dispatch_failed");
    expect(latest.summary).toContain("no agent configured");
    expect(onOutcome).not.toHaveBeenCalled();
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
      enabled: () => true,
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

describe("dispatchWithEffectiveConfig", () => {
  it("dispatches against the Settings-page-configured agent card URL when no env var is set", async () => {
    const agent = await startAgent();
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp1");
    updateSettingsRow(db, { hermesAgentUrl: agent.agentCardUrl, hermesPollIntervalMs: 10 });

    dispatchWithEffectiveConfig(db, loadConfig(BASE_ENV), [alert]);

    await waitForOutcome(db, alert.id, "unreported");
    expect(agent.received).toHaveLength(1);
  });
});

describe("profile-aware dispatch", () => {
  /** A pending delegation already routed to profileId (null = default), as ingest would have left it. */
  function createRoutedAlert(db: Db, fingerprint: string, profile: { id: number; name: string } | null): AlertRow {
    const alert = createPendingAlert(db, fingerprint);
    db.update(delegations)
      .set({ profileId: profile?.id ?? null, ruleSnapshot: { name: "rule", ...(profile && { profile: profile.name }) } })
      .where(eq(delegations.alertId, alert.id))
      .run();
    return alert;
  }

  function bearerOf(agent: FakeA2aServer): string | undefined {
    const header = agent.calls[0]?.headers.authorization;
    return typeof header === "string" ? header : undefined;
  }

  it("sends each alert in one batch to its own profile's agent and token, and the default's to the default", async () => {
    const sre = await startAgent({ token: "sre-key" });
    const dbBot = await startAgent();
    const fallback = await startAgent({ token: "default-key" });
    const db = createTestDb();
    const sreProfile = createProfile(db, { name: "sre-bot", url: sre.agentCardUrl, apiKey: "sre-key" });
    const dbProfile = createProfile(db, { name: "db-bot", url: dbBot.agentCardUrl, apiKey: null });
    updateSettingsRow(db, { hermesAgentUrl: fallback.agentCardUrl, hermesAgentApiKey: "default-key", hermesPollIntervalMs: 10 });
    const a = createRoutedAlert(db, "fp-sre", sreProfile);
    const b = createRoutedAlert(db, "fp-db", dbProfile);
    const c = createRoutedAlert(db, "fp-default", null);

    dispatchWithEffectiveConfig(db, loadConfig(BASE_ENV), [a, b, c]);
    await waitForOutcome(db, a.id, "unreported");
    await waitForOutcome(db, b.id, "unreported");
    await waitForOutcome(db, c.id, "unreported");

    expect([sre, dbBot, fallback].map((agent) => agent.received.length)).toEqual([1, 1, 1]);
    // Each agent gets only its own credential — never another profile's, never the default's.
    expect(bearerOf(sre)).toBe("Bearer sre-key");
    expect(bearerOf(dbBot)).toBeUndefined();
    expect(bearerOf(fallback)).toBe("Bearer default-key");
  });

  it("fails the delegation — rather than falling back to the default endpoint — when its profile was deleted", async () => {
    const fallback = await startAgent();
    const db = createTestDb();
    const profile = createProfile(db, { name: "sre-bot", url: "http://sre.test/card.json", apiKey: "sre-key" });
    updateSettingsRow(db, { hermesAgentUrl: fallback.agentCardUrl });
    const alert = createRoutedAlert(db, "fp1", profile);
    deleteProfile(db, profile.id);

    dispatchWithEffectiveConfig(db, loadConfig(BASE_ENV), [alert]);

    const latest = await waitForOutcome(db, alert.id, "dispatch_failed");
    expect(latest.summary).toContain('"sre-bot" no longer exists');
    expect(fallback.calls).toHaveLength(0);
  });

  it("cancels on the profile the task was dispatched to, not the default endpoint", async () => {
    const sre = await startAgent();
    const fallback = await startAgent();
    sre.behavior = "run-forever";
    const db = createTestDb();
    const profile = createProfile(db, { name: "sre-bot", url: sre.agentCardUrl, apiKey: null });
    updateSettingsRow(db, { hermesAgentUrl: fallback.agentCardUrl });
    const alert = createRoutedAlert(db, "fp1", profile);
    const { taskId } = await clientFor(sre).sendMessage("hi", 2000);
    markDispatched(db, alert.id, taskId);

    await cancelDelegationWithEffectiveConfig(db, loadConfig(BASE_ENV), alert.id);

    expect(sre.canceledTaskIds).toEqual([taskId]);
    expect(fallback.callsTo("CancelTask")).toBe(0);
    expect(getLatestDelegation(db, alert.id)?.outcome).toBe("cancelled");
  });

  it("still marks a task cancelled when its profile was deleted, without calling any agent", async () => {
    const fallback = await startAgent();
    const db = createTestDb();
    const profile = createProfile(db, { name: "sre-bot", url: "http://sre.test/card.json", apiKey: null });
    updateSettingsRow(db, { hermesAgentUrl: fallback.agentCardUrl });
    const alert = createRoutedAlert(db, "fp1", profile);
    markDispatched(db, alert.id, "task-1");
    deleteProfile(db, profile.id);

    await cancelDelegationWithEffectiveConfig(db, loadConfig(BASE_ENV), alert.id);

    expect(fallback.calls).toHaveLength(0);
    expect(getLatestDelegation(db, alert.id)?.outcome).toBe("cancelled");
  });
});
