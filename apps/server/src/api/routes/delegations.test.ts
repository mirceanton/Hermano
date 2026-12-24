import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import type { ConversationPart, DelegationConversation } from "@hermano/shared";
import { ensureLocalOwner } from "../../auth/session.js";
import { alerts, delegations } from "../../db/schema.js";
import { createTestDb } from "../../db/test-helpers.js";
import { report, setup, startLlm, startMcp, text, tool } from "../../delegate/builtin.test-helpers.js";
import { appendConversationEntries } from "../../delegate/conversation.js";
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
    // One of a remote agent, from before there were profiles.
    const delegation = db
      .insert(delegations)
      .values({ alertId: alert.id, ruleSnapshot: { name: "manual", agent: "sre-bot" }, state: "finished", outcome: "resolved", summary: "cleaned up", runId: "task-1", delegatedAt: now, createdAt: now })
      .returning()
      .get();
    const parts: ConversationPart[] = [
      { type: "reasoning", text: "hmm" },
      { type: "sign_in_request", id: "s", server: "github", url: "https://github.test/login" },
    ];
    appendConversationEntries(db, delegation.id, [
      { key: "m1", kind: "message", role: "agent", parts },
      { key: "r1", kind: "reply", role: "user", author: "Ada", parts: [{ type: "text", text: "done" }] },
    ]);

    const found = await app.inject({ url: `/api/delegations/${delegation.id}/conversation` });
    const body = found.json<DelegationConversation>();
    expect(found.statusCode).toBe(200);
    expect(body).toMatchObject({ alertName: "Disk", pendingRequests: [], delegation: { id: delegation.id, rule: { agent: "sre-bot" }, runId: "task-1", outcome: "resolved", summary: "cleaned up" } });
    expect(body.entries).toMatchObject([
      { role: "agent", kind: "message", parts },
      { role: "user", kind: "reply", author: "Ada", parts: [{ type: "text", text: "done" }] },
    ]);

    expect((await app.inject({ url: "/api/delegations/999/conversation" })).statusCode).toBe(404);
  });
});

/** A delegation that waits for the approval of a tool call, and the routes as a user without a name sees them. */
async function setupDelegation() {
  const mcp = await startMcp({ tools: [tool("restart")], onCall: () => text("restarted") });
  const s = setup(await startLlm({ calls: [{ name: "k8s__restart" }] }, report()), { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
  s.addRule();
  const alertId = await s.fire();
  await s.awaitingInput(alertId);
  const app = Fastify();
  const user = ensureLocalOwner(s.db);
  app.addHook("onRequest", async (request) => {
    request.user = user;
  });
  registerDelegationRoutes(app, s.db);
  return { ...s, app, mcp, alertId, id: s.latest(alertId).id, call: (await s.requested(alertId))[0]!.id };
}

describe("a request the auth guard let through without a user", () => {
  it.each([
    ["decision", { type: "tool_approval", decisions: [] }],
    ["decision", { type: "ask_user", id: "1", answers: [] }],
    ["approve-all", {}],
  ])("can't %s with %o, whatever the delegation", async (action, payload) => {
    const app = Fastify();
    registerDelegationRoutes(app, createTestDb());
    const response = await app.inject({ method: "POST", url: `/api/delegations/1/${action}`, payload });
    expect(response.statusCode).toBe(401);
  });
});

describe("POST /api/delegations/:id/decision", () => {
  const post = (app: FastifyInstance, id: number, payload: unknown) => app.inject({ method: "POST", url: `/api/delegations/${id}/decision`, payload: payload as object });

  it("records who decided and returns the conversation, with the delegation running again", async () => {
    const { app, mcp, id, alertId, call, finished } = await setupDelegation();
    const response = await post(app, id, { type: "tool_approval", decisions: [{ id: call, approved: false, reason: "too risky" }] });

    expect(response.statusCode).toBe(200);
    const body = response.json<DelegationConversation>();
    expect(body).toMatchObject({ delegation: { state: "running" }, pendingRequests: [] });
    expect(body.entries.filter((e) => e.kind === "decision")).toMatchObject([{ author: "Local Owner", parts: [{ type: "text", text: "Rejected: `k8s__restart {}`\nReason: too risky" }] }]);
    await finished(alertId);
    expect(mcp.calls).toEqual([]);
  });

  it("rejects malformed and incomplete decisions, an unknown delegation and one that isn't waiting", async () => {
    const { app, id, alertId, call, latest, cancel } = await setupDelegation();
    const complete = { type: "tool_approval", decisions: [{ id: call, approved: true }] };
    expect((await post(app, id, { type: "nope" })).statusCode).toBe(400);
    expect((await post(app, id, { type: "sign_in", action: "continue" })).statusCode).toBe(400);
    expect((await post(app, id, { type: "tool_approval", decisions: [] })).statusCode).toBe(400);
    expect((await post(app, id, { type: "ask_user", id: call, answers: [["x"]] })).statusCode).toBe(409);
    expect((await post(app, 999, complete)).statusCode).toBe(404);
    expect(latest(alertId).state).toBe("awaiting_input");
    await cancel(alertId);
    expect((await post(app, id, complete)).statusCode).toBe(409);
  });
});

describe("POST /api/delegations/:id/approve-all", () => {
  const post = (app: FastifyInstance, id: number) => app.inject({ method: "POST", url: `/api/delegations/${id}/approve-all` });

  it("approves the pending tool approval as the user, turns yolo on and returns the conversation", async () => {
    const { app, mcp, id, alertId, finished } = await setupDelegation();
    const response = await post(app, id);

    expect(response.statusCode).toBe(200);
    const body = response.json<DelegationConversation>();
    expect(body.delegation).toMatchObject({ state: "running", yolo: true });
    expect(body.entries.filter((e) => e.kind === "decision")).toMatchObject([{ author: "Local Owner", parts: [{ type: "text", text: "Approved: `k8s__restart {}`" }] }]);
    await finished(alertId);
    expect(mcp.calls).toHaveLength(1);
  });

  it("answers 404 for an unknown delegation and 409 for one that is finished", async () => {
    const { app, id, alertId, cancel } = await setupDelegation();
    expect((await post(app, 999)).statusCode).toBe(404);
    await cancel(alertId);
    expect((await post(app, id)).statusCode).toBe(409);
  });
});
