import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDbClient } from "./client.js";
import { runMigrations } from "./migrate.js";

const drizzleDir = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "drizzle");
const STATE_OUTCOME_TAG = "0006_delegation_state_outcome";
const REMOVE_A2A_TAG = "0024_remove_a2a";

const tmpDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A copy of the migrations folder whose journal stops just before the given migration. */
function migrationsBefore(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "hermano-migrations-"));
  tmpDirs.push(dir);
  cpSync(drizzleDir, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  journal.entries = journal.entries.slice(0, journal.entries.findIndex((e) => e.tag === tag));
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

describe("delegation state/outcome migration", () => {
  it("maps every old status to a finished state and an outcome, keeping summaries", () => {
    const sqlite = new Database(":memory:");
    migrate(drizzle(sqlite), { migrationsFolder: migrationsBefore(STATE_OUTCOME_TAG) });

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

describe("A2A agents migration", () => {
  it("drops profiles and Hermes settings, points every rule at the default, and leaves history intact", () => {
    const sqlite = new Database(":memory:");
    sqlite.pragma("foreign_keys = ON");
    migrate(drizzle(sqlite), { migrationsFolder: migrationsBefore("0008_a2a_agents") });

    const nowMs = Date.now();
    sqlite
      .prepare(
        `INSERT INTO alerts (id, fingerprint, alert_name, severity, labels, annotations, generator_url, starts_at, created_at, updated_at)
         VALUES (1, 'fp', 'A', 'critical', '{}', '{}', '', ?, ?, ?)`,
      )
      .run(nowMs, nowMs, nowMs);
    sqlite.prepare("INSERT INTO hermes_profiles (id, name, url, api_key, created_at, updated_at) VALUES (1, 'sre-bot', 'http://sre.test', 'k', ?, ?)").run(nowMs, nowMs);
    sqlite
      .prepare("INSERT INTO delegation_rules (id, name, matchers, enabled, profile_id, created_at, updated_at) VALUES (1, 'crashloops', '{\"a\":\"b\"}', 1, 1, ?, ?)")
      .run(nowMs, nowMs);
    sqlite
      .prepare(
        `INSERT INTO delegations (id, alert_id, rule_id, profile_id, rule_snapshot, state, outcome, summary, delegated_at, created_at)
         VALUES (1, 1, 1, 1, '{"name":"crashloops","profile":"sre-bot"}', 'finished', 'resolved', 'fixed it', ?, ?)`,
      )
      .run(nowMs, nowMs);
    sqlite
      .prepare("INSERT INTO settings (id, hermes_agent_url, hermes_agent_api_key, hermes_dispatch_timeout_ms, hermes_poll_interval_ms, updated_at) VALUES (1, 'http://hermes.test', 'key', 120000, 500, ?)")
      .run(nowMs);

    migrate(drizzle(sqlite), { migrationsFolder: migrationsBefore(REMOVE_A2A_TAG) });

    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agents").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT agent_id FROM delegation_rules").get()).toEqual({ agent_id: null });
    expect(sqlite.prepare("SELECT id, agent_id, rule_snapshot, outcome, summary FROM delegations").get()).toEqual({
      id: 1,
      agent_id: null,
      rule_snapshot: '{"name":"crashloops","profile":"sre-bot"}',
      outcome: "resolved",
      summary: "fixed it",
    });
    // The saved timeouts carry over; the Hermes URL and key are gone.
    expect(sqlite.prepare("SELECT dispatch_timeout_ms, poll_interval_ms FROM settings").get()).toEqual({
      dispatch_timeout_ms: 120000,
      poll_interval_ms: 500,
    });
    const settingsColumns = (sqlite.prepare("PRAGMA table_info(settings)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(settingsColumns).not.toContain("hermes_agent_url");
    expect(settingsColumns).not.toContain("hermes_agent_api_key");

    // The renamed table still enforces its foreign keys, and only one default.
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    sqlite.prepare("INSERT INTO agents (id, name, card_url, is_default, created_at, updated_at) VALUES (1, 'a', 'http://a.test', 1, ?, ?)").run(nowMs, nowMs);
    sqlite.prepare("UPDATE delegation_rules SET agent_id = 1").run();
    expect(() => sqlite.prepare("DELETE FROM agents WHERE id = 1").run()).toThrow(/FOREIGN KEY/);
    expect(() =>
      sqlite.prepare("INSERT INTO agents (name, card_url, is_default, created_at, updated_at) VALUES ('b', 'http://b.test', 1, ?, ?)").run(nowMs, nowMs),
    ).toThrow(/UNIQUE/);
  });
});

describe("removal of A2A agents migration", () => {
  type Row = Record<string, unknown>;
  const NOW = 1_800_000_000_000;
  const SECRETS = ["bearer-secret-value", "header-secret-value", "oauth-secret-value", "mcp-token-value", "delegation-token-value"];
  /** What the migration is allowed to change, by table. */
  const DROPPED: Record<string, string[]> = {
    delegation_rules: ["agent_id"],
    delegations: ["agent_id", "delegation_token"],
    settings: ["poll_interval_ms", "mcp_token"],
  };

  function insert(sqlite: Database.Database, table: string, row: Row) {
    const values = Object.values(row).map((value) => (value !== null && typeof value === "object" ? JSON.stringify(value) : value));
    sqlite.prepare(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${values.map(() => "?").join(", ")})`).run(...values);
  }

  /** Every row of every table but the agents and drizzle's own. */
  function dump(sqlite: Database.Database): Record<string, Row[]> {
    const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('agents', '__drizzle_migrations')").pluck().all() as string[];
    return Object.fromEntries(tables.map((table) => [table, sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1`).all() as Row[]]));
  }

  /** The database file of an instance that used both A2A agents and profiles, just before the migration. */
  function oldDatabase() {
    const dir = mkdtempSync(join(tmpdir(), "hermano-db-"));
    tmpDirs.push(dir);
    const path = join(dir, "hermano.sqlite3");
    const db = createDbClient(path);
    migrate(db, { migrationsFolder: migrationsBefore(REMOVE_A2A_TAG) });
    const sqlite = db.$client;
    const times = { created_at: NOW, updated_at: NOW };

    const agents = [
      { id: 1, name: "plain", auth_type: "none", is_default: 1 },
      { id: 2, name: "bearer", auth_type: "bearer", bearer_token: SECRETS[0] },
      { id: 3, name: "headers", auth_type: "headers", headers: { "x-api-key": SECRETS[1] } },
      { id: 4, name: "oauth", auth_type: "oauth", oauth_token_url: "http://idp.test/token", oauth_client_id: "hermano", oauth_client_secret: SECRETS[2] },
      { id: 5, name: "default (env)", auth_type: "none", is_env: 1 },
    ];
    for (const agent of agents) insert(sqlite, "agents", { card_url: "http://agent.test/card.json", ...agent, ...times });

    const rules = [
      { id: 1, name: "default", agent_id: null, profile: null },
      { id: 2, name: "agent", agent_id: 2, profile: null, message_template: "{{alertName}}", yolo: 1, dispatch_timeout_ms: 5, awaiting_input_timeout_ms: 6 },
      { id: 3, name: "oauth agent", agent_id: 4, profile: null, enabled: 0 },
      { id: 4, name: "profile", agent_id: null, profile: "sre", max_turns: 7, max_tokens: 8 },
    ];
    for (const rule of rules) insert(sqlite, "delegation_rules", { enabled: 1, matchers: { rule: rule.name }, ...rule, ...times });

    insert(sqlite, "users", { id: 1, oidc_subject: "ada", email: "ada@example.com", name: "Ada", ...times });
    insert(sqlite, "sessions", { id: "session", user_id: 1, created_at: NOW, expires_at: NOW + 1 });
    insert(sqlite, "settings", {
      id: 1,
      public_url: "https://hermano.test",
      dispatch_timeout_ms: 1000,
      awaiting_input_timeout_ms: 2000,
      poll_interval_ms: 3000,
      oidc_issuer_url: "https://idp.test",
      oidc_client_id: "client",
      oidc_client_secret: "kept",
      session_secret: "kept",
      pushover_api_token: "kept",
      pushover_user_key: "kept",
      pushover_notify_on_completed: 1,
      mcp_token: SECRETS[3],
      message_template: "Look at {{alertName}}",
      updated_at: NOW,
    });

    const a2a = { rule_id: 2, agent_id: 2, rule_snapshot: { name: "agent", agent: "bearer", matchers: { rule: "agent" } } };
    const builtIn = { rule_id: 4, agent_id: null, rule_snapshot: { name: "profile", profile: "sre", maxTurns: 7 } };
    const inFlight = { outcome: null, summary: null, completed_at: null };
    const delegations: Row[] = [
      // The past, including that of deleted agents and of Hermes, whose profiles were unrelated to today's.
      ...["resolved", "mitigated", "no_action_needed", "needs_human", "failed", "timed_out", "cancelled", "dispatch_failed", "unreported"].map((outcome) => ({ ...a2a, outcome, summary: `it was ${outcome}` })),
      { ...a2a, agent_id: null, rule_id: null, rule_snapshot: { name: "manual", agent: "deleted" }, root_cause: "a full disk", actions_taken: ["deleted logs"], follow_up: "buy a disk" },
      { ...a2a, agent_id: null, rule_id: null, rule_snapshot: { name: "old", profile: "hermes" } },
      { ...a2a, agent_id: null, rule_snapshot: { name: "default" }, outcome: "dispatch_failed", summary: "no default agent configured" },
      { ...builtIn, total_tokens: 30, input_tokens: 10, output_tokens: 20, tokens_incomplete: 1 },
      // In flight with an A2A agent.
      { ...a2a, ...inFlight, state: "pending", run_id: null, dispatched_at: null },
      { ...a2a, ...inFlight, state: "running" },
      { ...a2a, ...inFlight, state: "awaiting_input", awaiting_since: NOW, dispatch_paused_ms: 5, yolo_by: "Ada" },
      { ...a2a, ...inFlight, state: "running", agent_id: null, rule_snapshot: { name: "manual", agent: "deleted" } },
      { ...a2a, ...inFlight, state: "pending", agent_id: null, rule_snapshot: { name: "default" } },
      { ...a2a, state: "running", outcome: "mitigated", summary: "reported while still working", completed_at: null },
      // In flight with a profile.
      { ...builtIn, ...inFlight, state: "pending", dispatched_at: null },
      { ...builtIn, ...inFlight, state: "pending", dispatched_at: null, queued_since: NOW },
      { ...builtIn, ...inFlight, state: "running" },
      { ...builtIn, ...inFlight, state: "running", queued_since: NOW, dispatch_paused_ms: 5 },
      { ...builtIn, ...inFlight, state: "awaiting_input", awaiting_since: NOW },
    ];
    delegations.forEach((values, i) => {
      const id = i + 1;
      insert(sqlite, "alerts", { id, fingerprint: `fp${id}`, alert_name: `Alert ${id}`, severity: "critical", labels: { id: `${id}` }, annotations: {}, starts_at: NOW, resolved_at: id % 2 ? NOW : null, ...times });
      insert(sqlite, "alert_triggers", { id, alert_id: id, fired_at: NOW, created_at: NOW });
      insert(sqlite, "delegations", {
        id,
        alert_id: id,
        trigger_id: id,
        state: "finished",
        outcome: "resolved",
        summary: "fixed it",
        delegated_at: NOW,
        dispatched_at: NOW,
        completed_at: NOW,
        created_at: NOW,
        run_id: values.agent_id === undefined ? null : `task-${id}`,
        delegation_token: `${SECRETS[4]}-${id}`,
        ...values,
      });
      const entries = [
        { key: "m1", kind: "message", role: "agent", parts: [{ type: "text", text: "Looking." }, { type: "tool_call", id: "c", name: "logs", args: { pod: "a" } }] },
        { key: "m2", kind: "message", role: "agent", parts: [{ type: "sign_in_request", id: "s", server: "github", url: "http://idp.test/start" }] },
        { key: "r", kind: "reply", role: "user", author: "Ada", parts: [{ type: "text", text: "go on" }] },
        { key: "d", kind: "decision", role: "user", author: "Ada", parts: [{ type: "text", text: "Approved: restart_pod" }] },
      ];
      for (const entry of entries) insert(sqlite, "delegation_entries", { delegation_id: id, at: NOW, ...entry });
      if ("profile" in (values.rule_snapshot as object) && values.state && values.state !== "pending") {
        insert(sqlite, "agent_runs", { delegation_id: id, system_prompt: "p", model: "m", unreachable_servers: ["k8s"], created_at: NOW });
        insert(sqlite, "agent_run_messages", { id, delegation_id: id, kind: "turn", message: { role: "assistant" }, created_at: NOW });
        insert(sqlite, "agent_run_tool_calls", { id, message_id: id, call_id: "c", name: "k8s__logs", arguments: "{}", input_requested_at: NOW });
      }
    });
    return { path, db, sqlite };
  }

  it("only ends what A2A agents were still working on, and keeps every other row as it was", () => {
    const { db, sqlite } = oldDatabase();
    const before = dump(sqlite);
    const startedAt = Date.now();

    runMigrations(db);

    const after = dump(sqlite);
    const cancelled = { state: "finished", outcome: "cancelled", awaiting_since: null, completed_at: expect.any(Number), summary: expect.stringContaining("no longer supports A2A agents") };
    const changes: Record<number, Row> = {
      ...Object.fromEntries([14, 15, 16, 17, 18].map((id) => [id, cancelled])),
      19: { state: "finished", completed_at: expect.any(Number) },
    };
    const expected = Object.fromEntries(
      Object.entries(before).map(([table, rows]) => [
        table,
        rows.map((row) => ({
          ...Object.fromEntries(Object.entries(row).filter(([column]) => !DROPPED[table]?.includes(column))),
          ...(table === "delegations" && changes[row.id as number]),
        })),
      ]),
    );
    expect(after).toEqual(expected);
    expect(Object.values(after).every((rows) => rows.length > 0)).toBe(true);

    const completedAt = sqlite.prepare("SELECT DISTINCT completed_at FROM delegations WHERE id BETWEEN 14 AND 19").pluck().all() as number[];
    for (const at of completedAt) {
      expect(at).toBeGreaterThanOrEqual(startedAt);
      expect(at).toBeLessThanOrEqual(Date.now());
    }
  });

  it("leaves a sound schema, in which nothing refers to agents", () => {
    const { db, sqlite } = oldDatabase();
    runMigrations(db);

    expect(sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    expect(sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
    expect((sqlite.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL").pluck().all() as string[]).filter((sql) => /\bagents\b|agent_id|mcp_token|delegation_token|poll_interval/i.test(sql))).toEqual([]);
    sqlite.prepare("DELETE FROM delegation_rules WHERE id = 2").run();
    expect(sqlite.prepare("SELECT rule_id FROM delegations WHERE id = 1").get()).toEqual({ rule_id: null });
  });

  /** The removed secrets that are still in the database files. */
  function secretsIn(path: string): string[] {
    const files = [path, `${path}-wal`].filter(existsSync).map((file) => readFileSync(file, "latin1")).join();
    return SECRETS.filter((secret) => files.includes(secret));
  }

  it("leaves none of the removed secrets behind in the database files", () => {
    const { db, path } = oldDatabase();
    // An agent that was deleted before the upgrade.
    db.$client.exec("PRAGMA wal_checkpoint(TRUNCATE); DELETE FROM agents WHERE id = 3");
    expect(secretsIn(path)).toEqual(SECRETS);

    runMigrations(db);

    expect(secretsIn(path)).toEqual([]);
  });

  it("still erases them at the next start if Hermano was killed right after migrating", () => {
    const { db, path } = oldDatabase();
    migrate(db, { migrationsFolder: drizzleDir });
    db.$client.close();
    expect(secretsIn(path)).not.toEqual([]);

    runMigrations(createDbClient(path));

    expect(secretsIn(path)).toEqual([]);
  });

  it.each([
    ["the database can't be rewritten", "BEGIN IMMEDIATE", true],
    ["something still reads the old contents", "BEGIN; SELECT * FROM alerts", false],
  ])("starts anyway with a warning if %s, and tries again at the next start", (_, block, migrated) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, path } = oldDatabase();
    if (migrated) migrate(db, { migrationsFolder: drizzleDir });
    db.$client.pragma("wal_checkpoint(TRUNCATE)");
    db.$client.pragma("busy_timeout = 0");
    const other = createDbClient(path).$client;
    other.exec(block);

    for (let start = 1; start <= 2; start++) {
      runMigrations(db);
      expect(warn).toHaveBeenCalledTimes(start);
      expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/credentials .* may still be in the database file.* next start/), expect.any(Error));
      expect(secretsIn(path)).not.toEqual([]);
    }

    other.exec("ROLLBACK");
    runMigrations(db);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(secretsIn(path)).toEqual([]);
  });

  it("doesn't rewrite the database at every start", () => {
    const { db, sqlite } = oldDatabase();
    runMigrations(db);
    sqlite.exec("CREATE TABLE filler AS SELECT zeroblob(100000) AS b; DROP TABLE filler");
    const free = sqlite.pragma("freelist_count", { simple: true });
    expect(free).toBeGreaterThan(10);

    runMigrations(db);

    expect(sqlite.pragma("freelist_count", { simple: true })).toBe(free);
  });
});
