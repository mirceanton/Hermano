import { describe, expect, it, vi } from "vitest";
import { report, setup, startLlm, stubPushover, PUSHOVER_ENV } from "./builtin.test-helpers.js";
import { updateSettingsRow } from "../settings/queries.js";
import { delegations } from "../db/schema.js";
import { deleteRule } from "../rules/queries.js";
import { resumeRunningDelegations } from "./delegate.js";

const NO_DEFAULT = "there was no default profile to handle the alert: define one in the config file (HERMANO_CONFIG_FILE)";

describe("without a default profile", () => {
  /** An app that was started without a config file. */
  async function empty() {
    const llm = await startLlm();
    const pushes = stubPushover();
    vi.spyOn(console, "error").mockImplementation(() => {});
    return { ...setup(llm, { configFile: false, env: PUSHOVER_ENV }), llm, pushes };
  }

  it("ends the delegations that need it as dispatch_failed, whether made by a rule or by hand, saying why and notifying", async () => {
    const s = await empty();
    const byHand = await s.fire("a");
    await s.delegate(byHand);
    s.addRule();
    const byRule = await s.fire("b");

    for (const alertId of [byHand, byRule]) {
      const delegation = await s.finished(alertId);
      expect(delegation).toMatchObject({ outcome: "dispatch_failed", summary: NO_DEFAULT, dispatchedAt: null, completedAt: expect.any(Date) });
      expect(delegation.ruleSnapshot).not.toHaveProperty("profile");
    }
    // The first alert was also pushed for matching no rule.
    await vi.waitFor(() => expect(s.pushes.filter((push) => push.get("message")!.includes("no default profile"))).toHaveLength(2));
    expect(await s.cancel(byRule)).toBe(409);
  });

  it("ends one that was still pending when Hermano stopped, too", async () => {
    const s = await empty();
    const alertId = await s.fire();
    const now = new Date();
    s.db.insert(delegations).values({ alertId, ruleSnapshot: { name: "manual" }, state: "pending", delegatedAt: now, createdAt: now }).run();

    resumeRunningDelegations(s.db, s.config);

    expect(await s.finished(alertId)).toMatchObject({ outcome: "dispatch_failed", summary: NO_DEFAULT });
  });

  it("names the profile a rule picked instead, if it picked one", async () => {
    const s = await empty();
    s.addRule({ profile: "sre" });
    expect(await s.finished(await s.fire())).toMatchObject({ outcome: "dispatch_failed", summary: 'profile "sre" doesn\'t exist in the config file' });
  });
});

describe("the message to the agent", () => {
  const prompt = (llm: Awaited<ReturnType<typeof startLlm>>) => llm.requests[0]!.body.messages[1]!.content;

  it("is the Settings-page template for a rule without its own, and for a manual delegation", async () => {
    for (const manual of [false, true]) {
      const llm = await startLlm(report());
      const s = setup(llm);
      updateSettingsRow(s.db, { messageTemplate: "DEFAULT {{alertName}} by {{ruleName}} x{{timesFired}}" });
      if (!manual) s.addRule();
      const alertId = await s.fire();
      if (manual) await s.delegate(alertId);
      await s.finished(alertId);

      expect(prompt(llm)).toBe(`DEFAULT Disk by ${manual ? "manual" : "disks"} x1`);
    }
  });

  it("is the matching rule's own template for a manual delegation, which is still named manual in it", async () => {
    const llm = await startLlm(report());
    const s = setup(llm);
    const alertId = await s.fire();
    s.addRule({ messageTemplate: "RULE by {{ruleName}}" });
    await s.delegate(alertId);
    await s.finished(alertId);

    expect(prompt(llm)).toBe("RULE by manual");
  });

  it("is the rule's own template if it has one", async () => {
    const llm = await startLlm(report());
    const s = setup(llm);
    updateSettingsRow(s.db, { messageTemplate: "DEFAULT" });
    s.addRule({ messageTemplate: "RULE {{labels.alertname}}" });
    await s.finished(await s.fire());

    expect(prompt(llm)).toBe("RULE Disk");
  });

  it("is the Settings-page template if the rule's own is blank", async () => {
    const llm = await startLlm(report());
    const s = setup(llm);
    updateSettingsRow(s.db, { messageTemplate: "DEFAULT" });
    s.addRule({ messageTemplate: "  " });
    await s.finished(await s.fire());

    expect(prompt(llm)).toBe("DEFAULT");
  });
});

describe("cancelling", () => {
  it("answers 409 for an alert that was never delegated, or whose delegation has finished, without changing it", async () => {
    const s = setup(await startLlm(report()));
    const alertId = await s.fire();
    expect(await s.cancel(alertId)).toBe(409);

    const rule = s.addRule();
    const delegated = await s.fire("other");
    await s.finished(delegated);
    deleteRule(s.db, rule.id);
    expect(await s.cancel(delegated)).toBe(409);
    expect(s.latest(delegated).outcome).toBe("resolved");
  });

  it("only cancels the alert's latest delegation", async () => {
    const llm = await startLlm(report({ outcome: "failed" }), { hang: true });
    const s = setup(llm);
    s.addRule();
    const alertId = await s.fire();
    const first = await s.finished(alertId);
    await s.delegate(alertId);
    await vi.waitFor(() => expect(llm.requests).toHaveLength(2));

    expect(await s.cancel(alertId)).toBe(200);

    expect(s.latest(alertId)).toMatchObject({ outcome: "cancelled", summary: "cancelled by user" });
    expect(s.db.select().from(delegations).all().find((row) => row.id === first.id)).toMatchObject({ outcome: "failed" });
    await vi.waitFor(() => expect(llm.aborted).toBe(1));
  });
});
