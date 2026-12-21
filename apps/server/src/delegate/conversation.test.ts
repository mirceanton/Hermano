import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { A2aClient } from "../a2a/client.js";
import { FakeA2aServer } from "../a2a/fake-server.js";
import { alerts, delegations, type AlertRow } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import { appendConversationEntries, getConversation, getDelegationConversation, storeTaskHistory } from "./conversation.js";
import { dispatch } from "./delegate.js";
import { getLatestDelegation } from "./queries.js";

type Db = ReturnType<typeof createTestDb>;

const servers: FakeA2aServer[] = [];

async function startAgent(): Promise<FakeA2aServer> {
  const server = await new FakeA2aServer().start();
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

function createPendingAlert(db: Db, fingerprint: string): AlertRow {
  const now = new Date();
  const alert = db
    .insert(alerts)
    .values({ fingerprint, alertName: "TestAlert", severity: "critical", labels: {}, annotations: {}, generatorUrl: "", startsAt: now, createdAt: now, updatedAt: now })
    .returning()
    .get();
  db.insert(delegations).values({ alertId: alert.id, ruleSnapshot: { name: "manual" }, state: "pending", delegatedAt: now, createdAt: now }).run();
  return alert;
}

const FAST = { dispatchTimeoutMs: 5000, pollIntervalMs: 10 };

describe("storing a delegation's conversation", () => {
  it("stores what Hermano sent, the agent's messages, tool calls and results, and reasoning, in order", async () => {
    const agent = await startAgent();
    agent.steps = [
      { thought: "the pod is probably crash-looping" },
      { toolCall: { id: "c1", name: "kubectl_get", args: { resource: "pods" } } },
      { toolResult: { id: "c1", name: "kubectl_get", response: { items: 3 } } },
      { text: "restarted it" },
    ];
    agent.reply = "all fixed";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp");

    dispatch(db, new A2aClient({ agentCardUrl: agent.agentCardUrl }), [alert], FAST);

    const delegation = getLatestDelegation(db, alert.id)!;
    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("finished"), { interval: 10 });
    const entries = getConversation(db, delegation.id);

    expect(entries.map((e) => [e.role, e.parts])).toEqual([
      ["user", [{ type: "text", text: expect.stringContaining("Alert: TestAlert") }]],
      ["agent", [{ type: "reasoning", text: "the pod is probably crash-looping" }]],
      ["agent", [{ type: "tool_call", id: "c1", name: "kubectl_get", args: { resource: "pods" } }]],
      ["agent", [{ type: "tool_result", id: "c1", name: "kubectl_get", result: { items: 3 } }]],
      ["agent", [{ type: "text", text: "restarted it" }]],
      ["agent", [{ type: "text", text: "all fixed" }]],
    ]);
    expect(entries.every((e) => e.kind === "message" && e.author === null)).toBe(true);
  });

  it("stores each message once however many polls return it", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    agent.steps = [{ text: "looking" }, { text: "still looking" }];
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp");
    const delegation = getLatestDelegation(db, alert.id)!;

    dispatch(db, new A2aClient({ agentCardUrl: agent.agentCardUrl }), [alert], FAST);

    await vi.waitFor(() => expect(agent.callsTo("GetTask")).toBeGreaterThanOrEqual(5), { interval: 10 });
    expect(getConversation(db, delegation.id).map((e) => e.parts[0])).toEqual([
      { type: "text", text: expect.stringContaining("Alert: TestAlert") },
      { type: "text", text: "looking" },
      { type: "text", text: "still looking" },
    ]);
  });

  it("keeps the conversation readable after the agent forgets the task and the alert is archived", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    agent.steps = [{ text: "on it" }];
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp");
    const delegation = getLatestDelegation(db, alert.id)!;

    dispatch(db, new A2aClient({ agentCardUrl: agent.agentCardUrl }), [alert], FAST);
    await vi.waitFor(() => expect(getConversation(db, delegation.id)).toHaveLength(2), { interval: 10 });

    agent.forgetTasks();
    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("finished"), { interval: 10 });
    db.update(alerts).set({ resolvedAt: new Date() }).where(eq(alerts.id, alert.id)).run();

    const conversation = getDelegationConversation(db, delegation.id)!;
    expect(conversation.delegation).toMatchObject({ state: "finished", outcome: "failed" });
    expect(conversation.alertName).toBe("TestAlert");
    expect(conversation.entries.map((e) => e.parts[0])).toEqual([
      { type: "text", text: expect.stringContaining("Alert: TestAlert") },
      { type: "text", text: "on it" },
    ]);
  });

  it("stores the sent message even when the agent answers with a message instead of a task", async () => {
    const agent = await startAgent();
    agent.behavior = "already-complete";
    agent.reply = "nothing to do";
    const db = createTestDb();
    const alert = createPendingAlert(db, "fp");
    const delegation = getLatestDelegation(db, alert.id)!;

    dispatch(db, new A2aClient({ agentCardUrl: agent.agentCardUrl }), [alert], FAST);

    await vi.waitFor(() => expect(getLatestDelegation(db, alert.id)?.state).toBe("finished"), { interval: 10 });
    expect(getConversation(db, delegation.id).map((e) => e.role)).toEqual(["user", "agent"]);
  });

  it("keeps entries of different kinds, authors and delegations apart, and dedupes by key", () => {
    const db = createTestDb();
    const a = getLatestDelegationOf(db, createPendingAlert(db, "a"));
    const b = getLatestDelegationOf(db, createPendingAlert(db, "b"));

    appendConversationEntries(db, a, [{ key: "note:1", kind: "note", role: "system", parts: [{ type: "text", text: "auto-approved kubectl_get" }] }]);
    appendConversationEntries(db, a, [{ key: "reply:1", kind: "message", role: "user", author: "alice@example.com", parts: [{ type: "text", text: "go ahead" }] }]);
    appendConversationEntries(db, a, [{ key: "note:1", kind: "note", role: "system", parts: [{ type: "text", text: "duplicate" }] }]);
    storeTaskHistory(db, b, [{ messageId: "m1", role: "agent", parts: [{ type: "text", text: "hi" }] }]);
    storeTaskHistory(db, b, [{ messageId: "m1", role: "agent", parts: [{ type: "text", text: "hi" }] }]);

    expect(getConversation(db, a).map((e) => [e.kind, e.role, e.author])).toEqual([
      ["note", "system", null],
      ["message", "user", "alice@example.com"],
    ]);
    expect(getConversation(db, b)).toHaveLength(1);
  });
});

function getLatestDelegationOf(db: Db, alert: AlertRow): number {
  return getLatestDelegation(db, alert.id)!.id;
}
