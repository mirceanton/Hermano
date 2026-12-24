import { eq } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { DelegationConversation } from "@hermano/shared";
import { createAgent, NO_AUTH } from "../../agents/queries.js";
import { A2aClient } from "../../a2a/client.js";
import { FakeA2aServer, type FakeAgentBehavior } from "../../a2a/fake-server.js";
import { ensureLocalOwner } from "../../auth/session.js";
import { alerts, delegations } from "../../db/schema.js";
import { createTestDb } from "../../db/test-helpers.js";
import { storeTaskHistory } from "../../delegate/conversation.js";
import { registerDelegationRoutes } from "./delegations.js";

describe("GET /api/delegations/:id/conversation", () => {
  it("returns the delegation with its stored conversation, or 404", async () => {
    const db = createTestDb();
    const app = Fastify();
    registerDelegationRoutes(app, db);
    const now = new Date();
    const alert = db
      .insert(alerts)
      .values({ fingerprint: "fp", alertName: "Disk", severity: "warning", labels: {}, annotations: {}, generatorUrl: "", startsAt: now, resolvedAt: now, createdAt: now, updatedAt: now })
      .returning()
      .get();
    const delegation = db
      .insert(delegations)
      .values({ alertId: alert.id, ruleSnapshot: { name: "manual" }, state: "finished", outcome: "resolved", summary: "cleaned up", delegatedAt: now, createdAt: now })
      .returning()
      .get();
    storeTaskHistory(db, delegation.id, [{ messageId: "m1", role: "agent", parts: [{ type: "reasoning", text: "hmm" }] }]);

    const found = await app.inject({ url: `/api/delegations/${delegation.id}/conversation` });
    const body = found.json<DelegationConversation>();
    expect(found.statusCode).toBe(200);
    expect(body).toMatchObject({ alertName: "Disk", delegation: { id: delegation.id, outcome: "resolved", summary: "cleaned up" } });
    expect(body.entries).toMatchObject([{ role: "agent", kind: "message", parts: [{ type: "reasoning", text: "hmm" }] }]);

    expect((await app.inject({ url: "/api/delegations/999/conversation" })).statusCode).toBe(404);
  });
});

async function setupDelegation(behavior: FakeAgentBehavior = "input-required") {
  const agent = await new FakeA2aServer().start();
  agent.behavior = behavior;
  const db = createTestDb();
  const registered = createAgent(db, { name: "fake", cardUrl: agent.agentCardUrl, ...NO_AUTH });
  const app = Fastify();
  const user = ensureLocalOwner(db);
  app.addHook("onRequest", async (request) => {
    request.user = user;
  });
  registerDelegationRoutes(app, db);

  const now = new Date();
  const alert = db
    .insert(alerts)
    .values({ fingerprint: "fp", alertName: "Disk", severity: "warning", labels: {}, annotations: {}, generatorUrl: "", startsAt: now, createdAt: now, updatedAt: now })
    .returning()
    .get();
  const sent = await new A2aClient({ agentCardUrl: agent.agentCardUrl }).sendMessage("alert", 2000);
  const delegation = db
    .insert(delegations)
    .values({ alertId: alert.id, agentId: registered.id, ruleSnapshot: { name: "manual" }, state: "awaiting_input", runId: sent.taskId, delegatedAt: now, dispatchedAt: now, awaitingSince: now, createdAt: now })
    .returning()
    .get();
  // What the poller stores of the agent's question.
  const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });
  await vi.waitFor(async () => expect((await client.getTask(sent.taskId)).state).not.toBe("working"));
  storeTaskHistory(db, delegation.id, (await client.getTask(sent.taskId)).history);
  return { agent, app, db, delegation };
}

describe("POST /api/delegations/:id/reply", () => {
  const setup = () => setupDelegation();
  it("sends the reply to the agent, records who sent it and returns the conversation, with the delegation running again", async () => {
    const { agent, app, delegation } = await setup();
    try {
      const response = await app.inject({ method: "POST", url: `/api/delegations/${delegation.id}/reply`, payload: { text: "  Yes, restart it  " } });

      expect(response.statusCode).toBe(200);
      const body = response.json<DelegationConversation>();
      expect(body.delegation.state).toBe("running");
      expect(body.entries.filter((e) => e.kind === "reply")).toMatchObject([{ author: "Local Owner", parts: [{ type: "text", text: "Yes, restart it" }] }]);
      expect(agent.received.at(-1)).toMatchObject({ text: "Yes, restart it", taskId: delegation.runId });
    } finally {
      await agent.stop();
    }
  });

  it("rejects an empty reply, an unknown delegation and one that isn't waiting", async () => {
    const { agent, app, db, delegation } = await setup();
    try {
      expect((await app.inject({ method: "POST", url: `/api/delegations/${delegation.id}/reply`, payload: { text: "  " } })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: "/api/delegations/999/reply", payload: { text: "hi" } })).statusCode).toBe(404);
      db.update(delegations).set({ state: "running" }).where(eq(delegations.id, delegation.id)).run();
      expect((await app.inject({ method: "POST", url: `/api/delegations/${delegation.id}/reply`, payload: { text: "hi" } })).statusCode).toBe(409);
    } finally {
      await agent.stop();
    }
  });

  it("answers 502 when the agent can't be reached, leaving the delegation waiting", async () => {
    const { agent, app, db, delegation } = await setup();
    await agent.stop();
    const response = await app.inject({ method: "POST", url: `/api/delegations/${delegation.id}/reply`, payload: { text: "hi" } });

    expect(response.statusCode).toBe(502);
    expect(db.select().from(delegations).where(eq(delegations.id, delegation.id)).get()?.state).toBe("awaiting_input");
  });
});

describe("a request the auth guard let through without a user", () => {
  it.each([
    ["reply", { text: "hi" }],
    ["decision", { type: "tool_approval", decisions: [] }],
    ["approve-all", {}],
  ])("can't %s, whatever the delegation", async (action, payload) => {
    const app = Fastify();
    registerDelegationRoutes(app, createTestDb());
    const response = await app.inject({ method: "POST", url: `/api/delegations/1/${action}`, payload });
    expect(response.statusCode).toBe(401);
  });
});

describe("POST /api/delegations/:id/decision", () => {
  const post = (app: FastifyInstance, id: number, payload: unknown) => app.inject({ method: "POST", url: `/api/delegations/${id}/decision`, payload: payload as object });

  it("sends a complete decision to the agent, records who decided and returns the conversation", async () => {
    const { agent, app, delegation } = await setupDelegation("tool-approval");
    try {
      const response = await post(app, delegation.id, { type: "tool_approval", decisions: [{ id: "approval-1", approved: false, reason: "too risky" }] });

      expect(response.statusCode).toBe(200);
      const body = response.json<DelegationConversation>();
      expect(body.delegation.state).toBe("running");
      expect(body.entries.filter((e) => e.kind === "decision")).toMatchObject([{ author: "Local Owner", parts: [{ type: "text", text: "Rejected: restart_pod\nReason: too risky" }] }]);
      expect(agent.received.at(-1)?.hitl).toEqual({ type: "tool_approval_response", approvals: [{ id: "approval-1", approved: false, rejection_reason: "too risky" }] });
    } finally {
      await agent.stop();
    }
  });

  it("rejects malformed and incomplete decisions, an unknown delegation and one that isn't waiting", async () => {
    const { agent, app, db, delegation } = await setupDelegation("tool-approval");
    try {
      expect((await post(app, delegation.id, { type: "nope" })).statusCode).toBe(400);
      expect((await post(app, delegation.id, { type: "tool_approval", decisions: [] })).statusCode).toBe(400);
      expect((await post(app, 999, { type: "sign_in", action: "continue" })).statusCode).toBe(404);
      expect((await post(app, delegation.id, { type: "sign_in", action: "continue" })).statusCode).toBe(400);
      db.update(delegations).set({ state: "running" }).where(eq(delegations.id, delegation.id)).run();
      expect((await post(app, delegation.id, { type: "sign_in", action: "continue" })).statusCode).toBe(409);
    } finally {
      await agent.stop();
    }
  });

  it("answers 502 with the agent's error when it rejects the decision, leaving the request answerable", async () => {
    const { agent, app, db, delegation } = await setupDelegation("tool-approval");
    try {
      agent.rejectNextDecision = "approval is stale";
      const decision = { type: "tool_approval", decisions: [{ id: "approval-1", approved: true }] };

      const rejected = await post(app, delegation.id, decision);
      expect(rejected.statusCode).toBe(502);
      expect(rejected.json<{ error: string }>().error).toContain("approval is stale");
      expect(db.select().from(delegations).where(eq(delegations.id, delegation.id)).get()?.state).toBe("awaiting_input");

      expect((await post(app, delegation.id, decision)).statusCode).toBe(200);
    } finally {
      await agent.stop();
    }
  });
});

describe("POST /api/delegations/:id/approve-all", () => {
  const post = (app: FastifyInstance, id: number) => app.inject({ method: "POST", url: `/api/delegations/${id}/approve-all` });

  it("approves the pending tool approval as the user, turns yolo on and returns the conversation", async () => {
    const { agent, app, delegation } = await setupDelegation("tool-approval");
    try {
      const response = await post(app, delegation.id);

      expect(response.statusCode).toBe(200);
      const body = response.json<DelegationConversation>();
      expect(body.delegation).toMatchObject({ state: "running", yolo: true });
      expect(body.entries.filter((e) => e.kind === "decision")).toMatchObject([{ author: "Local Owner", parts: [{ type: "text", text: "Approved: restart_pod" }] }]);
      expect(agent.received.at(-1)?.hitl).toEqual({ type: "tool_approval_response", approvals: [{ id: "approval-1", approved: true }] });
    } finally {
      await agent.stop();
    }
  });

  it("answers 404 for an unknown delegation and 409 for one that is finished", async () => {
    const { agent, app, db, delegation } = await setupDelegation("tool-approval");
    try {
      expect((await post(app, 999)).statusCode).toBe(404);
      db.update(delegations).set({ state: "finished", outcome: "unreported" }).where(eq(delegations.id, delegation.id)).run();
      expect((await post(app, delegation.id)).statusCode).toBe(409);
    } finally {
      await agent.stop();
    }
  });
});
