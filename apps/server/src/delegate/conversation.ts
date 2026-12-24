import { asc, eq } from "drizzle-orm";
import type { ConversationEntry, DelegationConversation } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import { toDelegation } from "../alerts/queries.js";
import { alerts, delegationEntries, delegations, type DelegationEntryRow, type NewDelegationEntryRow } from "../db/schema.js";
import { delegationChanged } from "../run/live.js";
import { callsAwaitingInput, toRequests } from "../run/requests.js";

/** What a caller supplies for an entry; the rest is filled in on storage. */
export type NewConversationEntry = Pick<NewDelegationEntryRow, "key" | "kind" | "role" | "parts"> & { author?: string | null };

/** Appends entries to a delegation's conversation, skipping any whose key is already stored. */
export function appendConversationEntries(db: DbClient, delegationId: number, entries: NewConversationEntry[]): void {
  if (entries.length === 0) return;
  const at = new Date();
  db.insert(delegationEntries)
    .values(entries.map((entry) => ({ ...entry, author: entry.author ?? null, delegationId, at })))
    .onConflictDoNothing()
    .run();
  delegationChanged(delegationId);
}

function toConversationEntry(row: DelegationEntryRow): ConversationEntry {
  return { id: row.id, kind: row.kind, role: row.role, author: row.author, parts: row.parts, at: row.at.getTime() };
}

/** A delegation's stored conversation, oldest first. */
export function getConversation(db: DbClient, delegationId: number): ConversationEntry[] {
  return db.select().from(delegationEntries).where(eq(delegationEntries.delegationId, delegationId)).orderBy(asc(delegationEntries.id)).all().map(toConversationEntry);
}

/** The view of one delegation, or null if there's no such delegation. Read purely from storage: it doesn't depend on the agent or on the alert still being active. */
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
    alertActive: row.alert.resolvedAt == null,
    entries: getConversation(db, delegationId),
    pendingRequests: row.delegation.state === "awaiting_input" ? toRequests(callsAwaitingInput(db, delegationId)) : [],
  };
}
