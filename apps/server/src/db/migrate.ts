import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { DbClient } from "./client.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = join(__dirname, "..", "..", "drizzle");

export function runMigrations(db: DbClient): void {
  const schemaVersion = () => db.$client.pragma("schema_version", { simple: true });
  const before = schemaVersion();
  migrate(db, { migrationsFolder });
  if (schemaVersion() === before) return;

  // What a migration deletes, such as stored credentials, otherwise stays readable in the freed parts of the database file and its WAL.
  db.$client.exec("VACUUM");
  db.$client.pragma("wal_checkpoint(TRUNCATE)");
}
