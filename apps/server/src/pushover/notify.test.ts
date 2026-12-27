import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config.js";
import { createTestDb } from "../db/test-helpers.js";
import { alerts, type AlertRow } from "../db/schema.js";
import { updateSettingsRow } from "../settings/queries.js";
import { notifyAwaitingInput, notifyDelegationOutcome, notifyRecurrence, notifyUnmanagedFiring, notifyUnmanagedResolved } from "./notify.js";

const BASE_ENV = { HERMANO_DATABASE_PATH: "/data/hermano.sqlite3" };

function insertAlert(db: ReturnType<typeof createTestDb>): AlertRow {
  const now = new Date();
  return db
    .insert(alerts)
    .values({
      fingerprint: "fp1",
      alertName: "TestAlert",
      severity: "critical",
      labels: {},
      annotations: { summary: "something is wrong" },
      generatorUrl: "",
      startsAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
}

function fetchCalls(fetchSpy: ReturnType<typeof vi.fn>): URLSearchParams[] {
  return fetchSpy.mock.calls.map((call) => call[1].body as URLSearchParams);
}

describe("pushover/notify", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does nothing when Pushover isn't configured", async () => {
    const db = createTestDb();
    const config = loadConfig(BASE_ENV);
    const alert = insertAlert(db);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await notifyUnmanagedFiring(db, config, alert);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends an unmanaged-firing push at normal priority when configured via settings", async () => {
    const db = createTestDb();
    const config = loadConfig(BASE_ENV);
    updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
    const alert = insertAlert(db);
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await notifyUnmanagedFiring(db, config, alert);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = fetchCalls(fetchSpy)[0]!;
    expect(body.get("token")).toBe("app-token");
    expect(body.get("user")).toBe("user-key");
    expect(body.get("priority")).toBe("0");
    expect(body.get("title")).toContain("TestAlert");
    expect(body.get("url")).toBe(`${config.webBaseUrl}/alerts/${alert.id}`);
  });

  it("builds the 'View in Hermano' link from the configured public URL rather than the server's local bind address", async () => {
    const db = createTestDb();
    const config = loadConfig(BASE_ENV);
    updateSettingsRow(db, {
      pushoverApiToken: "app-token",
      pushoverUserKey: "user-key",
      publicUrl: "https://hermano.example.com",
    });
    const alert = insertAlert(db);
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await notifyUnmanagedFiring(db, config, alert);

    expect(fetchCalls(fetchSpy)[0]?.get("url")).toBe(`https://hermano.example.com/alerts/${alert.id}`);
  });

  it("sends an unmanaged-resolved push at low priority", async () => {
    const db = createTestDb();
    const config = loadConfig(BASE_ENV);
    updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
    const alert = insertAlert(db);
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await notifyUnmanagedResolved(db, config, alert);

    expect(fetchCalls(fetchSpy)[0]?.get("priority")).toBe("-1");
  });

  it("sends a recurrence push at high priority", async () => {
    const db = createTestDb();
    const config = loadConfig(BASE_ENV);
    updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
    const alert = insertAlert(db);
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await notifyRecurrence(db, config, alert);

    expect(fetchCalls(fetchSpy)[0]?.get("priority")).toBe("1");
  });

  describe("notifyDelegationOutcome", () => {
    it("skips a resolved outcome by default (notifyOnCompleted off)", async () => {
      const db = createTestDb();
      const config = loadConfig(BASE_ENV);
      updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
      const alert = insertAlert(db);
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      await notifyDelegationOutcome(db, config, alert, "resolved", "fixed it");

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("sends a resolved outcome (low priority) once notifyOnCompleted is on", async () => {
      const db = createTestDb();
      const config = loadConfig(BASE_ENV);
      updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key", pushoverNotifyOnCompleted: true });
      const alert = insertAlert(db);
      const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);

      await notifyDelegationOutcome(db, config, alert, "resolved", "fixed it");

      const body = fetchCalls(fetchSpy)[0]!;
      expect(body.get("priority")).toBe("-1");
      expect(body.get("message")).toContain("fixed it");
    });

    it.each(["failed", "timed_out", "limit_exceeded", "unreported", "dispatch_failed"] as const)("always sends a %s outcome at high priority", async (outcome) => {
      const db = createTestDb();
      const config = loadConfig(BASE_ENV);
      updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
      const alert = insertAlert(db);
      const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);

      await notifyDelegationOutcome(db, config, alert, outcome, "could not fix it");

      const body = fetchCalls(fetchSpy)[0]!;
      expect(body.get("priority")).toBe("1");
      expect(body.get("message")).toContain("could not fix it");
    });

    it("sends a mitigated outcome at normal priority, with the reported sections", async () => {
      const db = createTestDb();
      const config = loadConfig(BASE_ENV);
      updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
      const alert = insertAlert(db);
      const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);

      await notifyDelegationOutcome(db, config, alert, "mitigated", "scaled up", {
        rootCause: "traffic spike",
        actionsTaken: ["added two replicas"],
        followUp: "review the autoscaler",
      });

      const body = fetchCalls(fetchSpy)[0]!;
      expect(body.get("priority")).toBe("0");
      expect(body.get("message")).toContain("scaled up");
      expect(body.get("message")).toContain("Root cause: traffic spike");
      expect(body.get("message")).toContain("- added two replicas");
      expect(body.get("message")).toContain("Follow-up: review the autoscaler");
    });

    it("sends needs_human at high priority", async () => {
      const db = createTestDb();
      const config = loadConfig(BASE_ENV);
      updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
      const alert = insertAlert(db);
      const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);

      await notifyDelegationOutcome(db, config, alert, "needs_human", "cannot get past the firewall");

      const body = fetchCalls(fetchSpy)[0]!;
      expect(body.get("priority")).toBe("1");
      expect(body.get("message")).toContain("needs a human");
    });

    it.each([
      ["needs_human", "The agent needs a human to deal with this alert."],
      ["failed", "The agent failed to fix this alert."],
      ["timed_out", "The agent timed out trying to fix this alert."],
      ["limit_exceeded", "The agent was stopped at a limit before it could fix this alert."],
      ["unreported", "The agent finished without reporting an outcome for this alert."],
      // It never got to try, so it can't have failed to fix anything.
      ["dispatch_failed", "The agent couldn't be started, so it did nothing about this alert."],
    ] as const)("says what %s means before the summary", async (outcome, meaning) => {
      const db = createTestDb();
      const config = loadConfig(BASE_ENV);
      updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
      const alert = insertAlert(db);
      const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);

      await notifyDelegationOutcome(db, config, alert, outcome, "the summary");

      expect(fetchCalls(fetchSpy)[0]?.get("message")).toBe(`${meaning}\n\nthe summary`);
    });

    it("skips no_action_needed unless notifyOnCompleted is on", async () => {
      const db = createTestDb();
      const config = loadConfig(BASE_ENV);
      updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
      const alert = insertAlert(db);
      const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);

      await notifyDelegationOutcome(db, config, alert, "no_action_needed", "false alarm");
      expect(fetchSpy).not.toHaveBeenCalled();

      updateSettingsRow(db, { pushoverNotifyOnCompleted: true });
      await notifyDelegationOutcome(db, config, alert, "no_action_needed", "false alarm");
      expect(fetchCalls(fetchSpy)[0]?.get("priority")).toBe("-1");
    });

    it.each([
      ["needs_human", "1"],
      ["failed", "1"],
      ["unreported", "1"],
      ["timed_out", "1"],
      ["limit_exceeded", "1"],
      ["dispatch_failed", "1"],
      ["mitigated", "0"],
    ] as const)("notifies %s at priority %s even with notifyOnCompleted off", async (outcome, priority) => {
      const db = createTestDb();
      const config = loadConfig(BASE_ENV);
      updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key", pushoverNotifyOnCompleted: false });
      const alert = insertAlert(db);
      const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);

      await notifyDelegationOutcome(db, config, alert, outcome, "the summary");

      const body = fetchCalls(fetchSpy)[0]!;
      expect(body.get("priority")).toBe(priority);
      expect(body.get("message")).toContain("the summary");
      expect(`${body.get("title")} ${body.get("message")}`).not.toMatch(/hermes/i);
    });

    it.each(["resolved", "no_action_needed"] as const)("sends %s at low priority only when notifyOnCompleted is on", async (outcome) => {
      const db = createTestDb();
      const config = loadConfig(BASE_ENV);
      updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
      const alert = insertAlert(db);
      const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);

      await notifyDelegationOutcome(db, config, alert, outcome, "done");
      expect(fetchSpy).not.toHaveBeenCalled();

      updateSettingsRow(db, { pushoverNotifyOnCompleted: true });
      await notifyDelegationOutcome(db, config, alert, outcome, "done");
      expect(fetchCalls(fetchSpy)[0]?.get("priority")).toBe("-1");
    });

    it("never notifies for a cancelled delegation", async () => {
      const db = createTestDb();
      const config = loadConfig(BASE_ENV);
      updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
      const alert = insertAlert(db);
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      await notifyDelegationOutcome(db, config, alert, "cancelled", "cancelled by user");

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it("sends an awaiting-input push at high priority, linking to the reply view", async () => {
    const db = createTestDb();
    const config = loadConfig(BASE_ENV);
    updateSettingsRow(db, { pushoverApiToken: "app-token", pushoverUserKey: "user-key" });
    const alert = insertAlert(db);
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await notifyAwaitingInput(db, config, alert, 7, "Should I restart the database?");

    const body = fetchCalls(fetchSpy)[0]!;
    expect(body.get("priority")).toBe("1");
    expect(body.get("message")).toContain("Should I restart the database?");
    expect(body.get("url")).toBe(`${config.webBaseUrl}/delegations/7`);
  });
});
