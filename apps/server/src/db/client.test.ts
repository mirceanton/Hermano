import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createDbClient } from "./client.js";

it("writes every commit to disk, so that none is lost with the power", () => {
  const directory = mkdtempSync(join(tmpdir(), "hermano-db-"));
  const { $client } = createDbClient(join(directory, "hermano.sqlite3"));
  try {
    expect($client.pragma("journal_mode", { simple: true })).toBe("wal");
    // SQLite only switches to its default for WAL mode once the database is used.
    $client.exec("CREATE TABLE t (a)");
    // 2 is FULL.
    expect($client.pragma("synchronous", { simple: true })).toBe(2);
  } finally {
    $client.close();
    rmSync(directory, { recursive: true });
  }
});
