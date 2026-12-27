import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { generateSQLiteDrizzleJson, generateSQLiteMigration } from "drizzle-kit/api";
import { describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import * as schema from "./schema.js";

const metaDir = new URL("../../drizzle/meta/", import.meta.url);
const readMeta = (file: string) => JSON.parse(readFileSync(new URL(file, metaDir), "utf8"));

/** Every column, foreign key and index, by name: added columns come last in a migrated table, wherever schema.ts has them. */
function structure(sqlite: Database.Database): unknown[] {
  const inAnyTable = (columns: string, pragma: string) =>
    sqlite
      .prepare(
        `SELECT t.name AS tbl, ${columns} FROM sqlite_master t JOIN ${pragma} p
         WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%' AND t.name <> '__drizzle_migrations' ORDER BY 1, 2`,
      )
      .all();
  return [
    ...inAnyTable("p.name, p.type, p.[notnull], p.dflt_value, p.pk", "pragma_table_info(t.name)"),
    ...inAnyTable("p.[from], p.[table], p.[to], p.on_update, p.on_delete", "pragma_foreign_key_list(t.name)"),
    ...sqlite.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all(),
  ];
}

// `drizzle-kit generate` compares schema.ts with the latest snapshot in drizzle/meta. A migration written
// entirely by hand leaves none behind, so that the next one generated repeats its changes. Have each
// migration generated instead, and edit its SQL before it is released if it has to do more. Do so too if it
// rebuilds a table: its `PRAGMA foreign_keys=OFF` does nothing in the transaction that migrations run in, so
// dropping the old table deletes the rows that reference it with ON DELETE CASCADE.
describe("schema.ts", () => {
  it("is what the snapshot of the latest migration describes", async () => {
    const { idx } = readMeta("_journal.json").entries.at(-1);
    const { tables, views } = readMeta(`${String(idx).padStart(4, "0")}_snapshot.json`);
    const current = await generateSQLiteDrizzleJson(schema);

    expect({ tables, views }).toEqual({ tables: current.tables, views: current.views });
  });

  it("is what the migrations build", async () => {
    const migrated = drizzle(new Database(":memory:"), { schema });
    runMigrations(migrated);
    const created = new Database(":memory:");
    const statements = await generateSQLiteMigration(await generateSQLiteDrizzleJson({}), await generateSQLiteDrizzleJson(schema));
    for (const statement of statements) created.exec(statement);

    expect(structure(migrated.$client)).toEqual(structure(created));
  });
});
