import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import type { ConversationPart, DelegationConversation, DelegationLogEntry, DelegationOutcome, DelegationState, Paginated } from "@hermano/shared";
import { ensureLocalOwner } from "../../auth/session.js";
import { alerts, delegations } from "../../db/schema.js";
import { createTestDb } from "../../db/test-helpers.js";
import { report, setup, startLlm, startMcp, text, tool } from "../../delegate/builtin.test-helpers.js";
import { appendConversationEntries } from "../../delegate/conversation.js";
import { registerDelegationRoutes } from "./delegations.js";

describe("GET /api/delegations", () => {
  /** The routes over a log that `add` puts one more delegation into, each newer than those before it. */
  function setupLog() {
    const db = createTestDb();
    const app = Fastify();
    registerDelegationRoutes(app, db);
    let minute = 0;
    const add = (alertName: string, ruleName: string, state: DelegationState, outcome: DelegationOutcome | null = null) => {
      const now = new Date(Date.UTC(2026, 0, 1, 0, minute++));
      const alert = db
        .insert(alerts)
        .values({ fingerprint: `fp${minute}`, alertName, labels: { hidden: "label" }, startsAt: now, createdAt: now, updatedAt: now })
        .returning()
        .get();
      return db
        .insert(delegations)
        .values({ alertId: alert.id, ruleSnapshot: { name: ruleName, profile: "sre" }, state, outcome, delegatedAt: now, createdAt: now })
        .returning()
        .get().id;
    };
    const list = async (query: Record<string, string> = {}) => {
      const response = await app.inject({ url: "/api/delegations", query });
      expect(response.statusCode).toBe(200);
      const body = response.json<Paginated<DelegationLogEntry>>();
      return { ...body, ids: body.data.map((entry) => entry.id) };
    };
    return { add, list };
  }

  it("lists everything, newest first, 25 to a page, without a filter", async () => {
    const { add, list } = setupLog();
    const ids = Array.from({ length: 27 }, (_, i) => add("Disk", "disks", i % 2 ? "running" : "finished", i % 2 ? null : "resolved")).reverse();

    expect(await list()).toMatchObject({ ids: ids.slice(0, 25), total: 27, page: 1, pageSize: 25 });
    expect(await list({ page: "2" })).toMatchObject({ ids: ids.slice(25), total: 27, page: 2 });
  });

  it("answers a page too large to be an offset with the last page that isn't, as empty as any past the end", async () => {
    const { add, list } = setupLog();
    add("Disk", "disks", "running");
    const lastPage = Math.floor(Number.MAX_SAFE_INTEGER / 25);

    for (const page of [lastPage - 1, lastPage]) expect(await list({ page: `${page}` })).toMatchObject({ ids: [], total: 1, page });
    for (const page of [`${lastPage + 1}`, `${Number.MAX_SAFE_INTEGER}`, "99999999999999999999", "9".repeat(400)]) {
      expect(await list({ page })).toMatchObject({ ids: [], total: 1, page: lastPage });
    }
  });

  it("finds a delegation awaiting input that is older than a page of others", async () => {
    const { add, list } = setupLog();
    const waiting = add("Disk", "disks", "awaiting_input");
    for (let i = 0; i < 25; i++) add("Disk", "disks", "finished", "resolved");

    expect(await list({ status: "awaiting_input" })).toMatchObject({ ids: [waiting], total: 1, page: 1 });
  });

  it("filters by an outcome, and pages through the matches only", async () => {
    const { add, list } = setupLog();
    const failed: number[] = [];
    for (let i = 0; i < 30; i++) {
      failed.unshift(add("Disk", "disks", "finished", "failed"));
      add("Disk", "disks", "finished", "resolved");
    }

    expect(await list({ status: "failed" })).toMatchObject({ ids: failed.slice(0, 25), total: 30 });
    expect(await list({ status: "failed", page: "2" })).toMatchObject({ ids: failed.slice(25), total: 30, page: 2 });
  });

  it("ignores a status that doesn't exist and a blank search, like a page that isn't a number", async () => {
    const { add, list } = setupLog();
    const id = add("Disk", "disks", "running");
    expect(await list({ status: "nope", search: "  ", page: "x" })).toMatchObject({ ids: [id], total: 1, page: 1 });
  });

  it("searches the alert's name and the name of the rule, whatever the case, and nothing else", async () => {
    const { add, list } = setupLog();
    const byAlert = add("DiskFull", "storage", "running");
    const byRule = add("HighLoad", "Überlast on disks", "running");
    for (let i = 0; i < 25; i++) add("Other", "manual", "running");

    expect(await list({ search: " DISK " })).toMatchObject({ ids: [byRule, byAlert], total: 2 });
    expect((await list({ search: "überLAST" })).ids).toEqual([byRule]);
    expect((await list({ search: "ÜBERLAST" })).ids).toEqual([byRule]);
    expect((await list({ search: "full storage" })).ids).toEqual([byAlert]);
    expect((await list({ search: "manual" })).total).toBe(25);
    for (const search of ["sre", "hidden", "fp1"]) expect(await list({ search })).toMatchObject({ ids: [], total: 0 });
  });

  it("takes wildcards and quotes in the search literally", async () => {
    const { add, list } = setupLog();
    const percent = add("Disk 90% full", "a", "running");
    const underscore = add("disk_full", "b", "running");
    const quoted = add("Disk", 'the "big" one\\two', "running");
    add("DiskFull", "c", "running");

    expect((await list({ search: "%" })).ids).toEqual([percent]);
    expect((await list({ search: "k_f" })).ids).toEqual([underscore]);
    expect((await list({ search: '"big"' })).ids).toEqual([quoted]);
    expect((await list({ search: "\\" })).ids).toEqual([quoted]);
    expect((await list({ search: "'" })).ids).toEqual([]);
  });

  it("combines the status with the search", async () => {
    const { add, list } = setupLog();
    const match = add("Disk", "a", "awaiting_input");
    add("Load", "a", "awaiting_input");
    for (let i = 0; i < 25; i++) add("Disk", "a", "running");

    expect(await list({ status: "awaiting_input", search: "disk" })).toMatchObject({ ids: [match], total: 1 });
  });
});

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
