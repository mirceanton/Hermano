import type { AlertDetail } from "@hermano/shared";
import { describe, expect, it } from "vitest";
import { report, setup, startLlm } from "../../delegate/builtin.test-helpers.js";
import { updateRule } from "../../rules/queries.js";

/** The app, whose only profile is `sre`, with a firing alert that no rule matched yet. */
async function withAlert() {
  const llm = await startLlm(report());
  const s = setup(llm);
  const alertId = await s.fire();
  const url = `/api/alerts/${alertId}`;
  const route = async () => (await s.app.inject({ url })).json<AlertDetail>().manualRoute;
  const post = (payload: object) => s.app.inject({ method: "POST", url: `${url}/delegate`, payload });
  return { ...s, alertId, route, post };
}

describe("where a manual delegation goes", () => {
  it("is the default profile, or what the matching rule names, disabled or not", async () => {
    const { route, addRule, db } = await withAlert();
    expect(await route()).toEqual({ profile: "sre", rule: null });

    const { id } = addRule({ profile: "media" });
    expect(await route()).toEqual({ profile: "media", rule: { name: "disks", enabled: true } });

    updateRule(db, id, { enabled: false });
    expect(await route()).toEqual({ profile: "media", rule: { name: "disks", enabled: false } });
  });

  it("can be chosen among the profiles of the config file", async () => {
    const { post, addRule, alertId, finished, latest } = await withAlert();
    addRule({ profile: "gone", maxTurns: 7 });

    for (const profile of ["gone", "", 5]) {
      const res = await post({ profile });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "profile not found" });
    }
    expect(latest(alertId)).toBeNull();

    expect((await post({ profile: "sre" })).statusCode).toBe(200);
    expect(await finished(alertId)).toMatchObject({ outcome: "resolved", ruleSnapshot: { name: "manual", profile: "sre" } });
    expect(latest(alertId).ruleSnapshot).not.toHaveProperty("maxTurns");
  });

  it("fails the dispatch, as for the rule itself, when the rule's profile is gone and no other is chosen", async () => {
    const { post, addRule, alertId, finished } = await withAlert();
    addRule({ profile: "gone" });

    expect((await post({})).statusCode).toBe(200);
    expect(await finished(alertId)).toMatchObject({ outcome: "dispatch_failed", summary: 'profile "gone" doesn\'t exist in the config file' });
  });
});
