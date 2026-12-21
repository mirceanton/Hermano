import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";

const drizzleDir = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "drizzle");
const STATE_OUTCOME_TAG = "0006_delegation_state_outcome";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A copy of the migrations folder whose journal stops just before the state/outcome split (dropping later migrations too). */
function migrationsBeforeStateOutcome(): string {
  const dir = mkdtempSync(join(tmpdir(), "hermano-migrations-"));
  tmpDirs.push(dir);
  cpSync(drizzleDir, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  journal.entries = journal.entries.slice(0, journal.entries.findIndex((e) => e.tag === STATE_OUTCOME_TAG));
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

describe("delegation state/outcome migration", () => {
  it("maps every old status to a finished state and an outcome, keeping summaries", () => {
    const sqlite = new Database(":memory:");
    migrate(drizzle(sqlite), { migrationsFolder: migrationsBeforeStateOutcome() });

    const nowMs = Date.now();
    sqlite
      .prepare(
        `INSERT INTO alerts (id, fingerprint, alert_name, severity, labels, annotations, generator_url, starts_at, created_at, updated_at)
         VALUES (1, 'fp', 'A', 'critical', '{}', '{}', '', ?, ?, ?)`,
      )
      .run(nowMs, nowMs, nowMs);

    const insert = sqlite.prepare(
      `INSERT INTO delegations (id, alert_id, rule_snapshot, status, run_id, summary, delegated_at, completed_at, created_at)
       VALUES (?, 1, '{"name":"manual"}', ?, ?, ?, ?, ?, ?)`,
    );
    const old = nowMs - 3_600_000;
    insert.run(1, "completed", "run-1", "fixed it", old, old, old);
    insert.run(2, "failed", null, "hermes unreachable", old, old, old);
    insert.run(3, "failed", "run-3", "agent gave up", old, old, old);
    insert.run(4, "timed_out", "run-4", "too slow", old, old, old);
    insert.run(5, "cancelled", "run-5", "cancelled by user", old, old, old);
    insert.run(6, "pending", null, null, old, null, old);
    insert.run(7, "dispatched", "run-7", null, old, null, old);

    const statements = readFileSync(join(drizzleDir, `${STATE_OUTCOME_TAG}.sql`), "utf8").split("--> statement-breakpoint");
    for (const statement of statements) sqlite.exec(statement);

    const rows = sqlite
      .prepare("SELECT id, state, outcome, summary, completed_at FROM delegations ORDER BY id")
      .all() as Array<{ id: number; state: string; outcome: string; summary: string | null; completed_at: number | null }>;

    expect(rows.map(({ id, state, outcome, summary }) => ({ id, state, outcome, summary }))).toEqual([
      { id: 1, state: "finished", outcome: "resolved", summary: "fixed it" },
      { id: 2, state: "finished", outcome: "dispatch_failed", summary: "hermes unreachable" },
      { id: 3, state: "finished", outcome: "failed", summary: "agent gave up" },
      { id: 4, state: "finished", outcome: "timed_out", summary: "too slow" },
      { id: 5, state: "finished", outcome: "cancelled", summary: "cancelled by user" },
      { id: 6, state: "finished", outcome: "cancelled", summary: "abandoned during the move to A2A" },
      { id: 7, state: "finished", outcome: "cancelled", summary: "abandoned during the move to A2A" },
    ]);
    // Kept as-is for completed rows, stamped for the abandoned in-flight ones.
    expect(rows[0]!.completed_at).toBe(old);
    expect(rows[5]!.completed_at).toBeGreaterThan(old);

    const columns = sqlite.prepare("PRAGMA table_info(delegations)").all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).not.toContain("status");
  });
});
