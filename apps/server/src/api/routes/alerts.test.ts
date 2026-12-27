import type { AlertDetail, AlertListItem, LabelMap, Paginated } from "@hermano/shared";
import { describe, expect, it } from "vitest";
import { alerts } from "../../db/schema.js";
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

describe("the alert history", () => {
  /** The app over a history that `add` puts one more alert into, each resolved after those before it. */
  async function withHistory() {
    const { app, db } = setup(await startLlm());
    let minute = 0;
    const add = (alertName: string, severity: string, labels: LabelMap = {}, resolved = true) => {
      const now = new Date(Date.UTC(2026, 0, 1, 0, minute++));
      return db
        .insert(alerts)
        .values({ fingerprint: `fp${minute}`, alertName, severity, labels, annotations: { summary: "noted" }, startsAt: now, resolvedAt: resolved ? now : null, createdAt: now, updatedAt: now })
        .returning()
        .get().id;
    };
    const list = async (query: Record<string, string> = {}) => {
      const response = await app.inject({ url: "/api/alerts", query: { status: "resolved", ...query } });
      expect(response.statusCode).toBe(200);
      const body = response.json<Paginated<AlertListItem>>();
      return { ...body, ids: body.data.map((alert) => alert.id) };
    };
    return { add, list };
  }

  it("lists every resolved alert, latest first, 25 to a page, without a filter", async () => {
    const { add, list } = await withHistory();
    const ids = Array.from({ length: 27 }, () => add("Disk", "warning")).reverse();
    add("Firing", "warning", {}, false);

    expect(await list()).toMatchObject({ ids: ids.slice(0, 25), total: 27, page: 1, pageSize: 25 });
    expect(await list({ page: "2", search: " ", severity: "" })).toMatchObject({ ids: ids.slice(25), total: 27, page: 2 });
  });

  it("answers a page too large to be an offset with the last page that isn't, as empty as any past the end", async () => {
    const { add, list } = await withHistory();
    add("Disk", "warning");
    const lastPage = Math.floor(Number.MAX_SAFE_INTEGER / 25);

    for (const page of [lastPage - 1, lastPage]) expect(await list({ page: `${page}` })).toMatchObject({ ids: [], total: 1, page });
    for (const page of [`${lastPage + 1}`, `${Number.MAX_SAFE_INTEGER}`, "99999999999999999999", "9".repeat(400)]) {
      expect(await list({ page })).toMatchObject({ ids: [], total: 1, page: lastPage });
    }
  });

  it("filters by severity, whatever the case, and pages through the matches only", async () => {
    const { add, list } = await withHistory();
    const critical: number[] = [];
    for (let i = 0; i < 30; i++) {
      critical.unshift(add("Disk", i % 2 ? "critical" : "Critical"));
      add("Disk", "warning");
    }
    add("Disk", "critical", {}, false);

    expect(await list({ severity: "critical" })).toMatchObject({ ids: critical.slice(0, 25), total: 30 });
    expect(await list({ severity: "critical", page: "2" })).toMatchObject({ ids: critical.slice(25), total: 30, page: 2 });
    expect(await list({ severity: "crit" })).toMatchObject({ ids: [], total: 0 });
  });

  it("searches the name and the labels as name=value, on every page, and nothing else", async () => {
    const { add, list } = await withHistory();
    const old = add("DiskFull", "warning", { instance: "NAS-1", team: "Küche" });
    const bare = add("NasDown", "warning");
    for (let i = 0; i < 25; i++) add("Other", "warning", { instance: "web" });

    expect(await list({ search: "nas" })).toMatchObject({ ids: [bare, old], total: 2 });
    expect((await list({ search: "INSTANCE=nas" })).ids).toEqual([old]);
    expect((await list({ search: "KÜCHE" })).ids).toEqual([old]);
    // Name and labels are one text, in the order of the alert.
    expect((await list({ search: "diskfull instance=nas-1 team=" })).ids).toEqual([old]);
    expect(await list({ search: "noted" })).toMatchObject({ ids: [], total: 0 });
  });

  it("takes wildcards in the search literally", async () => {
    const { add, list } = await withHistory();
    const percent = add("Disk", "warning", { threshold: "90%" });
    const underscore = add("Disk", "warning", { mount_point: "/" });
    add("Disk", "warning", { mountpoint: "/" });

    expect((await list({ search: "%" })).ids).toEqual([percent]);
    expect((await list({ search: "t_p" })).ids).toEqual([underscore]);
  });

  it("combines the severity with the search", async () => {
    const { add, list } = await withHistory();
    const match = add("Disk", "critical");
    add("Load", "critical");
    for (let i = 0; i < 25; i++) add("Disk", "warning");

    expect(await list({ severity: "critical", search: "disk" })).toMatchObject({ ids: [match], total: 1 });
  });
});
