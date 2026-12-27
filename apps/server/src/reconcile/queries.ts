import { isNull } from "drizzle-orm";
import type { DbClient } from "../db/client.js";
import { alerts, type AlertRow } from "../db/schema.js";

/** Every currently-active episode (resolvedAt IS NULL) — the set reconcile.ts diffs against Alertmanager's own active-alert list. */
export function getActiveAlertRows(db: DbClient): AlertRow[] {
  return db.select().from(alerts).where(isNull(alerts.resolvedAt)).all();
}
