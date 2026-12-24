import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { DbClient } from "./client.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = join(__dirname, "..", "..", "drizzle");

export function runMigrations(db: DbClient): void {
  migrate(db, { migrationsFolder });
  eraseDeletedData(db.$client);
}

/**
 * Erases what a migration deleted, such as stored credentials: it stays readable in
 * the freed parts of the database file and its WAL otherwise. A migration asks for this by
 * setting `user_version` to 1, which is only reset once it has worked, however many starts that takes.
 */
function eraseDeletedData(sqlite: DbClient["$client"]): void {
  if (sqlite.pragma("user_version", { simple: true }) === 0) return;
  try {
    sqlite.exec("VACUUM");
    // Reports being blocked by a reader in its result instead of throwing.
    const busy = sqlite.pragma("wal_checkpoint(TRUNCATE)", { simple: true });
    if (busy !== 0) throw new Error("the database is in use by another connection");
    sqlite.pragma("user_version = 0");
  } catch (err) {
    console.warn("database: credentials removed by an upgrade may still be in the database file, because rewriting it failed; trying again at the next start", err);
  }
}
