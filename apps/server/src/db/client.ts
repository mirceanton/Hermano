import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { registerTextFunctions } from "./search.js";
import * as schema from "./schema.js";

export type DbClient = ReturnType<typeof drizzle<typeof schema>>;

export function createDbClient(databasePath: string): DbClient {
  mkdirSync(dirname(databasePath), { recursive: true });

  const sqlite = new Database(databasePath);
  sqlite.pragma("journal_mode = WAL");
  // A commit must survive a power loss, which in WAL mode it doesn't by default here: were the
  // mark that a tool call has started lost, the call would be made again after the restart.
  sqlite.pragma("synchronous = FULL");
  sqlite.pragma("foreign_keys = ON");
  registerTextFunctions(sqlite);

  return drizzle(sqlite, { schema });
}
