import { describe, expect, it } from "vitest";
import { alerts, delegations } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import { appendConversationEntries, getConversation } from "./conversation.js";

type Db = ReturnType<typeof createTestDb>;

function createDelegation(db: Db, fingerprint: string): number {
  const now = new Date();
  const alert = db
    .insert(alerts)
    .values({ fingerprint, alertName: "TestAlert", severity: "critical", labels: {}, annotations: {}, generatorUrl: "", startsAt: now, createdAt: now, updatedAt: now })
    .returning()
    .get();
  return db.insert(delegations).values({ alertId: alert.id, ruleSnapshot: { name: "manual" }, state: "pending", delegatedAt: now, createdAt: now }).returning().get().id;
}

describe("storing a delegation's conversation", () => {
  it("keeps entries of different kinds, authors and delegations apart, and dedupes by key", () => {
    const db = createTestDb();
    const a = createDelegation(db, "a");
    const b = createDelegation(db, "b");

    appendConversationEntries(db, a, [{ key: "note:1", kind: "note", role: "system", parts: [{ type: "text", text: "auto-approved kubectl_get" }] }]);
    appendConversationEntries(db, a, [{ key: "decision:1", kind: "decision", role: "user", author: "alice@example.com", parts: [{ type: "text", text: "go ahead" }] }]);
    appendConversationEntries(db, a, [{ key: "note:1", kind: "note", role: "system", parts: [{ type: "text", text: "duplicate" }] }]);
    appendConversationEntries(db, b, [{ key: "note:1", kind: "message", role: "agent", parts: [{ type: "text", text: "hi" }] }]);

    expect(getConversation(db, a).map((e) => [e.kind, e.role, e.author, e.parts])).toEqual([
      ["note", "system", null, [{ type: "text", text: "auto-approved kubectl_get" }]],
      ["decision", "user", "alice@example.com", [{ type: "text", text: "go ahead" }]],
    ]);
    expect(getConversation(db, b)).toHaveLength(1);
  });
});
