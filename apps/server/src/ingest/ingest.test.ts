import { and, eq, isNull } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { DbClient } from "../db/client.js";
import { alerts, delegationRules, type AlertRow } from "../db/schema.js";
import { PUSHOVER_ENV, report, setup, startGatedLlm, stubPushover } from "../delegate/builtin.test-helpers.js";
import { delegateManually, recordReport, recordRunStarted, runEnded } from "../delegate/lifecycle.js";
import { countAlertTriggers, getDelegationsForAlert, getLatestDelegation } from "../delegate/queries.js";
import { createRule } from "../rules/queries.js";
import { processWebhook } from "./ingest.js";
import type { WebhookPayload } from "./payload.js";

/** The app, whose default profile uses a gated LLM. Without a config file there is no profile. */
async function start({ configFile = true }: { configFile?: boolean } = {}) {
  const { llm, asking, answer } = await startGatedLlm();
  const pushes = stubPushover();
  const { db, config, finished } = setup(llm, { configFile, env: PUSHOVER_ENV, profile: { name: "default" } });
  return {
    db,
    llm,
    finished,
    /** Waits until the runs of exactly these alerts wait for the model. */
    asking,
    answer,
    take: (payload: WebhookPayload) => processWebhook(db, config, payload),
    /** The titles of the notifications sent since this was last called. */
    pushed: () => pushes.splice(0).map((push) => push.get("title")),
  };
}

function getActiveAlert(db: DbClient, fingerprint: string): AlertRow {
  const alert = db
    .select()
    .from(alerts)
    .where(and(eq(alerts.fingerprint, fingerprint), isNull(alerts.resolvedAt)))
    .get();
  if (!alert) throw new Error(`expected an active alert for ${fingerprint}`);
  return alert;
}

function firingPayload(fingerprint: string, alertname: string, extraLabels: Record<string, string> = {}): WebhookPayload {
  return {
    status: "firing",
    alerts: [
      {
        status: "firing",
        labels: { alertname, severity: "critical", ...extraLabels },
        annotations: { summary: "test alert" },
        startsAt: new Date().toISOString(),
        endsAt: "",
        generatorURL: "",
        fingerprint,
      },
    ],
  };
}

function resolvedPayload(fingerprint: string, alertname: string): WebhookPayload {
  return {
    status: "resolved",
    alerts: [
      {
        status: "resolved",
        labels: { alertname, severity: "critical" },
        annotations: { summary: "test alert" },
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: new Date().toISOString(),
        generatorURL: "",
        fingerprint,
      },
    ],
  };
}

describe("processWebhook", () => {
  it("creates a row for a new firing alert", async () => {
    const { db, take } = await start();

    const res = take(firingPayload("fp1", "TestAlert"));
    expect(res.created).toBe(1);
    expect(res.updated).toBe(0);

    const alert = getActiveAlert(db, "fp1");
    expect(alert.alertName).toBe("TestAlert");
    expect(alert.resolvedAt).toBeNull();
    expect(countAlertTriggers(db, alert.id)).toBe(1);
    expect(getLatestDelegation(db, alert.id)).toBeNull();
  });

  it("logs another trigger instead of duplicating the alert on repeat firing", async () => {
    const { db, take } = await start();

    take(firingPayload("fp1", "TestAlert"));
    const res = take(firingPayload("fp1", "TestAlert"));
    expect(res.updated).toBe(1);
    expect(res.created).toBe(0);

    const rows = db.select().from(alerts).where(eq(alerts.fingerprint, "fp1")).all();
    expect(rows).toHaveLength(1);

    const alert = getActiveAlert(db, "fp1");
    expect(countAlertTriggers(db, alert.id)).toBe(2);
  });

  it("marks the existing row resolved in place", async () => {
    const { db, take } = await start();

    take(firingPayload("fp1", "TestAlert"));
    take(firingPayload("fp1", "TestAlert"));
    const alert = getActiveAlert(db, "fp1");

    const res = take(resolvedPayload("fp1", "TestAlert"));
    expect(res.resolved).toBe(1);

    const active = db
      .select()
      .from(alerts)
      .where(and(eq(alerts.fingerprint, "fp1"), isNull(alerts.resolvedAt)))
      .all();
    expect(active).toHaveLength(0);

    const reloaded = db.select().from(alerts).where(eq(alerts.id, alert.id)).get();
    expect(reloaded?.resolvedAt).not.toBeNull();
    expect(reloaded?.endsAt).not.toBeNull();

    // alert_triggers references alertId, unchanged by resolving in place.
    expect(countAlertTriggers(db, alert.id)).toBe(2);
  });

  it("still records history for a resolve with no prior firing", async () => {
    const { db, take } = await start();

    const res = take(resolvedPayload("fp-orphan", "TestAlert"));
    expect(res.resolved).toBe(1);

    const rows = db
      .select()
      .from(alerts)
      .where(eq(alerts.fingerprint, "fp-orphan"))
      .all()
      .filter((a) => a.resolvedAt != null);
    expect(rows).toHaveLength(1);
  });

  it("applies a delegation rule to new and already-firing alerts, but never to an unrelated alert", async () => {
    const { db, take, asking } = await start();

    // An unrelated alert fires first; it should not be delegated.
    take(firingPayload("fp-other", "OtherAlert"));

    // The target alert starts firing before any rule exists for it.
    take(firingPayload("fp1", "TargetAlert"));
    const alert = getActiveAlert(db, "fp1");
    expect(getLatestDelegation(db, alert.id)).toBeNull();

    // User decides, from alert history, that TargetAlert should now be forwarded.
    const now = new Date();
    const rule = db
      .insert(delegationRules)
      .values({
        name: "forward TargetAlert",
        matchers: { alertname: "TargetAlert" },
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();

    // The next re-notification of the already-firing alert becomes pending.
    const res = take(firingPayload("fp1", "TargetAlert"));
    const latest = getLatestDelegation(db, alert.id);
    expect(latest?.state).toBe("pending");
    expect(latest?.ruleSnapshot.name).toBe(rule.name);
    expect(latest?.ruleId).toBe(rule.id);
    expect(latest?.delegatedAt).toBeTruthy();
    expect(latest?.triggerId).not.toBeNull();
    expect(res).toMatchObject({ created: 0, updated: 1 });

    // The unrelated alert must remain undelegated.
    const otherAlert = getActiveAlert(db, "fp-other");
    expect(getLatestDelegation(db, otherAlert.id)).toBeNull();

    // A brand new alert of the matching kind is marked pending immediately on creation.
    take(firingPayload("fp2", "TargetAlert"));
    const alert2 = getActiveAlert(db, "fp2");
    const latest2 = getLatestDelegation(db, alert2.id);
    expect(latest2?.state).toBe("pending");

    const delegationsForAlert2 = getDelegationsForAlert(db, alert2.id);
    expect(delegationsForAlert2).toHaveLength(1);
    expect(delegationsForAlert2[0]?.ruleSnapshot.name).toBe(rule.name);
    expect(delegationsForAlert2[0]?.state).toBe("pending");

    // The runs of both start. The second waits for the first, as they are of the same rule.
    await asking("fp1");
    expect(getLatestDelegation(db, alert2.id)).toMatchObject({ state: "pending", queuedSince: expect.any(Date) });
  });

  it("requires a manual retry, never an automatic re-match, once an alert has any delegation history", async () => {
    const { db, llm, take, asking, answer } = await start();
    const now = new Date();
    db.insert(delegationRules)
      .values({
        name: "forward TargetAlert",
        matchers: { alertname: "TargetAlert" },
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // First fire: matches and auto-delegates.
    take(firingPayload("fp1", "TargetAlert"));
    await asking("fp1");
    answer("fp1");
    const alert = getActiveAlert(db, "fp1");

    // Simulate that delegation failing.
    runEnded(db, getLatestDelegation(db, alert.id)!.id, { type: "failed", summary: "boom" }, () => {});

    // A further re-notification must NOT auto-delegate again.
    take(firingPayload("fp1", "TargetAlert"));
    expect(getDelegationsForAlert(db, alert.id)).toHaveLength(1);
    // An alert of the same rule gets its turn, and nothing else was started before it.
    take(firingPayload("fp2", "TargetAlert"));
    await asking("fp2");
    expect(llm.requests).toHaveLength(2);
  });

  it("does not delegate via a disabled rule", async () => {
    const { db, take, pushed } = await start();
    const now = new Date();
    db.insert(delegationRules)
      .values({
        name: "disabled rule",
        matchers: { alertname: "TargetAlert" },
        enabled: false,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    take(firingPayload("fp1", "TargetAlert"));
    expect(pushed()).toEqual(["🔥 TargetAlert"]);

    const alert = getActiveAlert(db, "fp1");
    expect(getLatestDelegation(db, alert.id)).toBeNull();
  });

  it("keeps a completed delegation's outcome intact once the alert resolves", async () => {
    const { db, take, asking, answer, finished } = await start();
    const now = new Date();
    db.insert(delegationRules)
      .values({
        name: "forward TargetAlert",
        matchers: { alertname: "TargetAlert" },
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    take(firingPayload("fp1", "TargetAlert"));
    const alert = getActiveAlert(db, "fp1");

    await asking("fp1");
    answer("fp1", report({ outcome: "resolved", summary: "fixed it" }));
    await finished(alert.id);

    take(resolvedPayload("fp1", "TargetAlert"));

    const reloaded = db.select().from(alerts).where(eq(alerts.id, alert.id)).get();
    expect(reloaded?.resolvedAt).not.toBeNull();

    const latest = getLatestDelegation(db, alert.id);
    expect(latest?.outcome).toBe("resolved");
    expect(latest?.summary).toBe("fixed it");
  });

  it("notifies about a brand-new alert that matches no rule, but only once", async () => {
    const { take, pushed } = await start();

    take(firingPayload("fp1", "TestAlert"));
    expect(pushed()).toEqual(["🔥 TestAlert"]);

    // A repeat notification while still unmanaged must not notify again (would be spammy).
    take(firingPayload("fp1", "TestAlert"));
    expect(pushed()).toEqual([]);
  });

  it("notifies that an alert resolved only when it was never delegated", async () => {
    const { db, take, pushed } = await start();
    const now = new Date();
    db.insert(delegationRules)
      .values({ name: "forward TargetAlert", matchers: { alertname: "TargetAlert" }, enabled: true, createdAt: now, updatedAt: now })
      .run();

    take(firingPayload("fp1", "UnmanagedAlert"));
    take(firingPayload("fp2", "TargetAlert"));

    pushed();
    take(resolvedPayload("fp1", "UnmanagedAlert"));
    expect(pushed()).toEqual(["✅ UnmanagedAlert resolved"]);

    take(resolvedPayload("fp2", "TargetAlert"));
    expect(pushed()).toEqual([]);
  });

  it("does not notify about a resolve when we never saw the alert firing", async () => {
    const { take, pushed } = await start();
    take(resolvedPayload("fp-orphan", "TestAlert"));
    expect(pushed()).toEqual([]);
  });

  it("cancels the waiting delegation of an episode that a payload resolved, and creates none for one first seen already resolved", async () => {
    const { db, take } = await start();
    createRule(db, { name: "tests", matchers: { alertname: "TestAlert" }, enabled: true });
    take(firingPayload("fp1", "TestAlert"));
    const alert = getActiveAlert(db, "fp1");

    expect(take(resolvedPayload("fp1", "TestAlert")).resolved).toBe(1);
    expect(getLatestDelegation(db, alert.id)).toMatchObject({ outcome: "cancelled", summary: "alert resolved before the run started" });

    expect(take(resolvedPayload("fp-orphan", "TestAlert")).resolved).toBe(1);
    const orphan = db.select().from(alerts).where(eq(alerts.fingerprint, "fp-orphan")).get()!;
    expect(getLatestDelegation(db, orphan.id)).toBeNull();
  });

  it("notifies about a recurrence when an already-completed episode fires again while still active", async () => {
    const { db, take, pushed } = await start();
    take(firingPayload("fp1", "TargetAlert"));
    const alert = getActiveAlert(db, "fp1");
    delegateManually(db, alert.id);
    recordRunStarted(db, getLatestDelegation(db, alert.id)!.id);
    recordReport(db, getLatestDelegation(db, alert.id)!.id, { outcome: "resolved", summary: "fixed it" });

    pushed();
    take(firingPayload("fp1", "TargetAlert"));
    expect(pushed()).toEqual(["⚠️ TargetAlert fired again"]);
  });

  it("notifies about a recurrence when a mitigated episode fires again", async () => {
    const { db, take, pushed } = await start();
    take(firingPayload("fp1", "TargetAlert"));
    const alert = getActiveAlert(db, "fp1");
    delegateManually(db, alert.id);
    recordRunStarted(db, getLatestDelegation(db, alert.id)!.id);
    recordReport(db, getLatestDelegation(db, alert.id)!.id, { outcome: "mitigated", summary: "scaled up" });
    take(resolvedPayload("fp1", "TargetAlert"));

    pushed();
    take(firingPayload("fp1", "TargetAlert"));
    expect(pushed()).toEqual(["🔥 TargetAlert", "⚠️ TargetAlert fired again"]);
  });

  it.each(["no_action_needed", "needs_human", "failed"] as const)("does not notify about a recurrence when the agent reported %s, as it fixed nothing", async (outcome) => {
    const { db, take, pushed } = await start();
    take(firingPayload("fp1", "TargetAlert"));
    const alert = getActiveAlert(db, "fp1");
    delegateManually(db, alert.id);
    recordRunStarted(db, getLatestDelegation(db, alert.id)!.id);
    recordReport(db, getLatestDelegation(db, alert.id)!.id, { outcome, summary: "looked at it" });

    pushed();
    take(firingPayload("fp1", "TargetAlert"));
    expect(pushed()).toEqual([]);
  });

  it("does not notify about a recurrence when the episode's latest delegation is not completed", async () => {
    const { db, take, pushed } = await start();
    take(firingPayload("fp1", "TargetAlert"));
    const alert = getActiveAlert(db, "fp1");
    delegateManually(db, alert.id);
    runEnded(db, getLatestDelegation(db, alert.id)!.id, { type: "failed", summary: "boom" }, () => {});

    pushed();
    take(firingPayload("fp1", "TargetAlert"));
    expect(pushed()).toEqual([]);
  });

  it("notifies about a recurrence when a brand-new episode fires after the prior episode (same fingerprint) was completed and resolved", async () => {
    const { db, take, pushed } = await start();
    take(firingPayload("fp1", "TargetAlert"));
    const alert = getActiveAlert(db, "fp1");
    delegateManually(db, alert.id);
    recordRunStarted(db, getLatestDelegation(db, alert.id)!.id);
    recordReport(db, getLatestDelegation(db, alert.id)!.id, { outcome: "resolved", summary: "fixed it" });
    take(resolvedPayload("fp1", "TargetAlert"));

    // Same fingerprint (AlertManager fingerprints are deterministic per label set), new episode.
    pushed();
    const res = take(firingPayload("fp1", "TargetAlert"));
    expect(res.created).toBe(1);
    expect(pushed()).toEqual(["🔥 TargetAlert", "⚠️ TargetAlert fired again"]);
  });

  it("does not notify about a recurrence for a fingerprint with no prior history at all", async () => {
    const { take, pushed } = await start();
    take(firingPayload("fp-new", "BrandNewAlert"));
    expect(pushed()).toEqual(["🔥 BrandNewAlert"]);
  });
});

describe("profile routing", () => {
  it("routes a matching alert to its rule's profile and freezes the profile onto the delegation", async () => {
    const { db, take } = await start();
    createRule(db, { name: "crashloops", matchers: { alertname: "Crash" }, enabled: true, profile: "sre" });

    take(firingPayload("fp1", "Crash"));
    const delegation = getLatestDelegation(db, getActiveAlert(db, "fp1").id)!;

    expect(delegation.ruleSnapshot).toEqual({ id: delegation.ruleId, name: "crashloops", matchers: { alertname: "Crash" }, profile: "sre" });
  });

  it("freezes the rule's yolo setting onto the delegation, and leaves it off by default", async () => {
    const { db, take } = await start();
    createRule(db, { name: "yolo", matchers: { alertname: "Crash" }, enabled: true, yolo: true });
    createRule(db, { name: "careful", matchers: { alertname: "Other" }, enabled: true });

    take(firingPayload("fp1", "Crash"));
    take(firingPayload("fp2", "Other"));

    expect(getLatestDelegation(db, getActiveAlert(db, "fp1").id)!.ruleSnapshot.yolo).toBe(true);
    expect(getLatestDelegation(db, getActiveAlert(db, "fp2").id)!.ruleSnapshot.yolo).toBeUndefined();
  });

  it("freezes the rule's timeout and limit overrides onto the delegation, and leaves them out when unset", async () => {
    const { db, take } = await start();
    createRule(db, { name: "slow", matchers: { alertname: "Crash" }, enabled: true, dispatchTimeoutMs: 7_200_000, awaitingInputTimeoutMs: 600_000, maxTurns: 5, maxTokens: 9000 });
    createRule(db, { name: "plain", matchers: { alertname: "Other" }, enabled: true });

    take(firingPayload("fp1", "Crash"));
    take(firingPayload("fp2", "Other"));

    expect(getLatestDelegation(db, getActiveAlert(db, "fp1").id)!.ruleSnapshot).toMatchObject({ dispatchTimeoutMs: 7_200_000, awaitingInputTimeoutMs: 600_000, maxTurns: 5, maxTokens: 9000 });
    const plain = getLatestDelegation(db, getActiveAlert(db, "fp2").id)!.ruleSnapshot;
    expect(plain).not.toHaveProperty("dispatchTimeoutMs");
    expect(plain).not.toHaveProperty("awaitingInputTimeoutMs");
    expect(plain).not.toHaveProperty("maxTurns");
    expect(plain).not.toHaveProperty("maxTokens");
  });

  it("sends the delegation to the default profile when the rule has none", async () => {
    const { db, take } = await start();
    createRule(db, { name: "everything critical", matchers: { severity: "critical" }, enabled: true });

    take(firingPayload("fp1", "Anything"));

    expect(getLatestDelegation(db, getActiveAlert(db, "fp1").id)!.ruleSnapshot.profile).toBe("default");
  });

  it("leaves the delegation without a profile when there is no default one", async () => {
    const { db, take } = await start({ configFile: false });
    createRule(db, { name: "everything critical", matchers: { severity: "critical" }, enabled: true });

    take(firingPayload("fp1", "Anything"));

    expect(getLatestDelegation(db, getActiveAlert(db, "fp1").id)!.ruleSnapshot).not.toHaveProperty("profile");
  });

  it("sends the specific alert to its own profile and everything else to the broader rule's, whichever rule is older", async () => {
    const { db, take } = await start();
    // The broad rule is created *first* — specificity, not creation order, must decide.
    createRule(db, { name: "all critical", matchers: { severity: "critical" }, enabled: true });
    createRule(db, { name: "postgres", matchers: { severity: "critical", alertname: "PostgresDown" }, enabled: true, profile: "db" });

    take(firingPayload("fp-pg", "PostgresDown"));
    take(firingPayload("fp-other", "DiskFull"));

    expect(getLatestDelegation(db, getActiveAlert(db, "fp-pg").id)!.ruleSnapshot.profile).toBe("db");
    expect(getLatestDelegation(db, getActiveAlert(db, "fp-other").id)!.ruleSnapshot).toMatchObject({ name: "all critical", profile: "default" });
  });

  it("routes a manual delegation by the currently-matching rule's profile", async () => {
    const { db, take } = await start();
    take(firingPayload("fp1", "Crash"));
    const alert = getActiveAlert(db, "fp1");

    // No rule matched when it fired (nothing was delegated), so it starts out on the default...
    delegateManually(db, alert.id, { defaultProfile: "default" });
    expect(getLatestDelegation(db, alert.id)!.ruleSnapshot).toEqual({ name: "manual", profile: "default" });
    runEnded(db, getLatestDelegation(db, alert.id)!.id, { type: "failed", summary: "boom" }, () => {});

    // ...but a retry after a rule naming a profile now exists follows that rule.
    createRule(db, { name: "crashloops", matchers: { alertname: "Crash" }, enabled: true, profile: "sre" });
    delegateManually(db, alert.id, { defaultProfile: "default" });
    expect(getLatestDelegation(db, alert.id)!.ruleSnapshot).toEqual({ name: "manual", profile: "sre", basedOn: "crashloops" });
  });

  it("routes a manual delegation by a disabled rule only when no enabled one matches", async () => {
    const { db, take } = await start();
    createRule(db, { name: "crashloops", matchers: { alertname: "Crash", severity: "critical" }, enabled: false, profile: "sre" });
    take(firingPayload("fp1", "Crash"));
    const alert = getActiveAlert(db, "fp1");
    expect(getLatestDelegation(db, alert.id)).toBeNull();

    delegateManually(db, alert.id, { defaultProfile: "default" });
    expect(getLatestDelegation(db, alert.id)!.ruleSnapshot).toEqual({ name: "manual", profile: "sre", basedOn: "crashloops" });
    runEnded(db, getLatestDelegation(db, alert.id)!.id, { type: "failed", summary: "boom" }, () => {});

    // Broader, but it is the one that delegates such alerts now.
    createRule(db, { name: "all critical", matchers: { severity: "critical" }, enabled: true, profile: "ops" });
    delegateManually(db, alert.id, { defaultProfile: "default" });
    expect(getLatestDelegation(db, alert.id)!.ruleSnapshot).toEqual({ name: "manual", profile: "ops", basedOn: "all critical" });
  });

  it("applies the matching rule's settings to a manual delegation, but not its yolo mode, unless another profile is chosen", async () => {
    const { db, take } = await start();
    const settings = { messageTemplate: "RULE", dispatchTimeoutMs: 1, awaitingInputTimeoutMs: 2, maxTurns: 3, maxTokens: 4 };
    createRule(db, { name: "crashloops", matchers: { alertname: "Crash" }, enabled: false, profile: "sre", yolo: true, ...settings });
    take(firingPayload("fp1", "Crash"));
    const alert = getActiveAlert(db, "fp1");
    const delegate = (opts: Parameters<typeof delegateManually>[2]) => {
      delegateManually(db, alert.id, { defaultProfile: "default", ...opts });
      const { id, ruleId, ruleSnapshot } = getLatestDelegation(db, alert.id)!;
      runEnded(db, id, { type: "failed", summary: "boom" }, () => {});
      expect(ruleId).toBeNull();
      return ruleSnapshot;
    };

    const based = { name: "manual", profile: "sre", basedOn: "crashloops", ...settings };
    expect(delegate({})).toEqual(based);
    expect(delegate({ profile: "sre" })).toEqual(based);
    expect(delegate({ yolo: true })).toEqual({ ...based, yolo: true });
    expect(delegate({ profile: "default" })).toEqual({ name: "manual", profile: "default" });
  });
});
