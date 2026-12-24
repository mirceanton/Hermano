import { asc, desc, eq } from "drizzle-orm";
import type { ConversationEntry, DelegationConversation, HitlRequestPart } from "@hermano/shared";
import type { A2aHistoryMessage } from "../a2a/client.js";
import type { DbClient } from "../db/client.js";
import { toDelegation } from "../alerts/queries.js";
import { alerts, delegationEntries, delegations, type DelegationEntryRow, type DelegationRow, type NewDelegationEntryRow } from "../db/schema.js";
import { callsAwaitingInput, toRequests } from "../run/requests.js";
import { usesProfile } from "./target.js";

/** What a caller supplies for an entry; the rest is filled in on storage. */
export type NewConversationEntry = Pick<NewDelegationEntryRow, "key" | "kind" | "role" | "parts"> & { author?: string | null };

/**
 * Appends entries to a delegation's conversation, skipping any whose key is
 * already stored — so the full history can be handed over on every poll and
 * only what's new lands. Later slices append other kinds (replies,
 * approvals, system notes) through here too.
 */
export function appendConversationEntries(db: DbClient, delegationId: number, entries: NewConversationEntry[]): void {
  if (entries.length === 0) return;
  const at = new Date();
  db.insert(delegationEntries)
    .values(entries.map((entry) => ({ ...entry, author: entry.author ?? null, delegationId, at })))
    .onConflictDoNothing()
    .run();
}

/** Stores the A2A messages of a polled task as entries of the delegation's conversation. */
export function storeTaskHistory(db: DbClient, delegationId: number, history: A2aHistoryMessage[]): void {
  appendConversationEntries(
    db,
    delegationId,
    history.map((message) => ({ key: `message:${message.messageId}`, kind: "message", role: message.role, parts: message.parts })),
  );
}

/**
 * Records a human's response to the agent — a free-text `reply`, or a
 * `decision` on a structured request — with who sent it. It is also an A2A
 * message that the agent echoes back in the task's history under the same
 * key, so this wins whichever of the two is stored first.
 */
export function recordHumanReply(db: DbClient, delegationId: number, messageId: string, text: string, author: string, kind: "reply" | "decision" = "reply"): void {
  db.insert(delegationEntries)
    .values({ delegationId, key: `message:${messageId}`, kind, role: "user", author, parts: [{ type: "text", text }], at: new Date() })
    .onConflictDoUpdate({
      target: [delegationEntries.delegationId, delegationEntries.key],
      set: { kind, author, parts: [{ type: "text", text }] },
    })
    .run();
}

/** Every human-in-the-loop request the agent's latest message carries, unless something was said since (e.g. a decision on it). */
function getPendingRequests(db: DbClient, delegationId: number): HitlRequestPart[] {
  const latest = db.select().from(delegationEntries).where(eq(delegationEntries.delegationId, delegationId)).orderBy(desc(delegationEntries.id)).limit(1).get();
  if (latest?.role !== "agent") return [];
  return latest.parts.filter((part): part is HitlRequestPart => part.type === "approval_request" || part.type === "question_request" || part.type === "sign_in_request");
}

/** The human-in-the-loop request the agent is waiting on: the one its latest message carries, unless something was said since (e.g. a decision on it). */
export function getPendingRequest(db: DbClient, delegationId: number): HitlRequestPart | null {
  return getPendingRequests(db, delegationId)[0] ?? null;
}

/**
 * The pending request, only when it is purely a tool approval: the latest
 * message carries nothing else for a human (a question, a sign-in link) and none
 * of its tools needs a sign-in. Safe to approve without anyone looking.
 */
export function getPendingToolApproval(db: DbClient, delegationId: number): Extract<HitlRequestPart, { type: "approval_request" }> | null {
  const requests = getPendingRequests(db, delegationId);
  const [request] = requests;
  if (requests.length !== 1 || request?.type !== "approval_request") return null;
  return request.tools.some((tool) => tool.signIn) ? null : request;
}

/** What a person can answer right now, each on its own. */
function requestsToAnswer(db: DbClient, delegation: DelegationRow): HitlRequestPart[] {
  if (delegation.state !== "awaiting_input") return [];
  if (usesProfile(delegation)) return toRequests(callsAwaitingInput(db, delegation.id));
  const request = getPendingRequest(db, delegation.id);
  return request ? [request] : [];
}

function toConversationEntry(row: DelegationEntryRow): ConversationEntry {
  return { id: row.id, kind: row.kind, role: row.role, author: row.author, parts: row.parts, at: row.at.getTime() };
}

/** A delegation's stored conversation, oldest first. */
export function getConversation(db: DbClient, delegationId: number): ConversationEntry[] {
  return db.select().from(delegationEntries).where(eq(delegationEntries.delegationId, delegationId)).orderBy(asc(delegationEntries.id)).all().map(toConversationEntry);
}

/** The chat view of one delegation, or null if there's no such delegation. Read purely from storage: it doesn't depend on the agent or on the alert still being active. */
export function getDelegationConversation(db: DbClient, delegationId: number): DelegationConversation | null {
  const row = db
    .select({ delegation: delegations, alert: alerts })
    .from(delegations)
    .innerJoin(alerts, eq(delegations.alertId, alerts.id))
    .where(eq(delegations.id, delegationId))
    .get();
  if (!row) return null;
  return {
    delegation: toDelegation(db, row.delegation),
    alertName: row.alert.alertName,
    fingerprint: row.alert.fingerprint,
    entries: getConversation(db, delegationId),
    pendingRequests: requestsToAnswer(db, row.delegation),
  };
}
