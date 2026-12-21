import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { DelegationConversation } from "@hermano/shared";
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
