import type { AlertDetail, AlertHistoryPage, DelegationOutcome, LabelMap } from "@hermano/shared";
import { describe, expect, it } from "vitest";
import { alerts, delegations } from "../../db/schema.js";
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
    const add = (alertName: string, severity: string, labels: LabelMap = {}, resolved = true, values: Partial<typeof alerts.$inferInsert> = {}) => {
      const now = new Date(Date.UTC(2026, 0, 1, 0, minute++));
      return db
        .insert(alerts)
        .values({ fingerprint: `fp${minute}`, alertName, severity, labels, annotations: { summary: "noted" }, startsAt: now, resolvedAt: resolved ? now : null, createdAt: now, updatedAt: now, ...values })
        .returning()
        .get().id;
    };
    /** Delegates an alert, by default later than ever before. Without an outcome, the delegation hasn't finished. */
    const delegate = (alertId: number, outcome: DelegationOutcome | null, at = minute++) => {
      const delegatedAt = new Date(Date.UTC(2026, 0, 1, 0, at));
      db.insert(delegations).values({ alertId, ruleSnapshot: { name: "manual" }, state: outcome ? "finished" : "running", outcome, delegatedAt, createdAt: delegatedAt }).run();
    };
    const list = async (query: Record<string, string> = {}) => {
      const response = await app.inject({ url: "/api/alerts", query: { status: "resolved", ...query } });
      expect(response.statusCode).toBe(200);
      const body = response.json<AlertHistoryPage>();
      return { ...body, ids: body.data.map((alert) => alert.id) };
    };
    return { add, delegate, list };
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

  it("searches the name with the labels as name=value, and the summary, on every page, and nothing else", async () => {
    const { add, list } = await withHistory();
    const old = add("DiskFull", "warning", { instance: "NAS-1", team: "Küche" });
    const bare = add("NasDown", "warning");
    for (let i = 0; i < 25; i++) add("Other", "warning", { instance: "web" });

    expect(await list({ search: "nas" })).toMatchObject({ ids: [bare, old], total: 2 });
    expect((await list({ search: "INSTANCE=nas" })).ids).toEqual([old]);
    expect((await list({ search: "KÜCHE" })).ids).toEqual([old]);
    // Name and labels are one text, in the order of the alert.
    expect((await list({ search: "diskfull instance=nas-1 team=" })).ids).toEqual([old]);
    expect((await list({ search: "nasdown noted" })).ids).toEqual([]);
    expect(await list({ search: "runbook" })).toMatchObject({ ids: [], total: 0 });

    const full = add("Volume", "warning", {}, true, { annotations: { summary: "Die Küche ist VOLL", runbook: "runbook" } });
    const without = add("Volume", "warning", {}, true, { annotations: {} });
    expect((await list({ search: "küche ist voll" })).ids).toEqual([full]);
    expect((await list({ search: "volume" })).ids).toEqual([without, full]);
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

  it("tells how each alert was handled by its latest delegation, and filters by that", async () => {
    const { add, delegate, list } = await withHistory();
    const [fixed, quiet, retried, broke, unfinished, never] = Array.from({ length: 6 }, () => add("Disk", "warning"));
    delegate(fixed!, "resolved");
    delegate(quiet!, "no_action_needed");
    delegate(retried!, "failed");
    delegate(retried!, "mitigated");
    delegate(broke!, "resolved", 200);
    // Later by its ID only.
    delegate(broke!, "needs_human", 200);
    // Later by its ID, but not by its time.
    delegate(broke!, "resolved", 100);
    delegate(unfinished!, null);
    delegate(add("Disk", "warning", {}, false), "resolved");

    const handlingCounts = { agent: 3, unsolved: 2, not_delegated: 1 };
    expect(await list()).toMatchObject({ total: 6, handlingCounts });
    expect(await list({ handling: "agent" })).toMatchObject({ ids: [retried, quiet, fixed], total: 3, handlingCounts });
    expect(await list({ handling: "unsolved" })).toMatchObject({ ids: [unfinished, broke], total: 2, handlingCounts });
    expect(await list({ handling: "not_delegated" })).toMatchObject({ ids: [never], total: 1, handlingCounts });
    for (const handling of ["", "nobody", "toString"]) expect(await list({ handling })).toMatchObject({ total: 6, handlingCounts });
  });

  it("counts the handling among those that pass the other filters, on every page", async () => {
    const { add, delegate, list } = await withHistory();
    const matching = Array.from({ length: 27 }, () => add("Disk", "critical")).reverse();
    for (const id of matching) delegate(id, "resolved");
    add("Disk", "critical");
    delegate(add("Disk", "warning"), "resolved");
    delegate(add("Load", "critical"), "failed");

    const query = { severity: "critical", search: "disk", handling: "agent", page: "2" };
    expect(await list(query)).toMatchObject({ ids: matching.slice(25), total: 27, page: 2, handlingCounts: { agent: 27, unsolved: 0, not_delegated: 1 } });
    expect(await list({ search: "nothing" })).toMatchObject({ ids: [], total: 0, handlingCounts: { agent: 0, unsolved: 0, not_delegated: 0 } });
  });

  it("sorts by title, which is the name if there is no summary, whatever the case", async () => {
    const { add, list } = await withHistory();
    const titled = (alertName: string, annotations: LabelMap) => add(alertName, "warning", {}, true, { annotations });
    const c = titled("A", { summary: "\n Cold" });
    const b = titled("bright", {});
    const d = titled("Dark", { summary: " \n" });
    const a = titled("Z", { summary: "ALARM" });
    const alsoB = titled("Z", { summary: "Bright" });

    // Among equals the newest comes first, either way.
    expect((await list({ sort: "alert", order: "asc" })).ids).toEqual([a, alsoB, b, c, d]);
    expect((await list({ sort: "alert" })).ids).toEqual([d, c, alsoB, b, a]);
  });

  it("sorts by outcome, with those that have none yet and then those never delegated last", async () => {
    const { add, delegate, list } = await withHistory();
    const [never, unfinished, unreported, failed, fixed, alsoFixed] = Array.from({ length: 6 }, () => add("Disk", "warning"));
    delegate(unfinished!, null);
    delegate(unreported!, "unreported");
    delegate(failed!, "failed");
    delegate(fixed!, "resolved");
    delegate(alsoFixed!, "resolved");

    expect((await list({ sort: "outcome", order: "asc" })).ids).toEqual([alsoFixed, fixed, failed, unreported, unfinished, never]);
    expect((await list({ sort: "outcome", order: "desc" })).ids).toEqual([never, unfinished, unreported, failed, alsoFixed, fixed]);
  });

  it("sorts by when they were resolved and by how long they lasted, and ignores what it doesn't know", async () => {
    const { add, list } = await withHistory();
    const at = (minutes: number) => new Date(Date.UTC(2026, 0, 2, 0, minutes));
    const lasting = (startsAt: Date, endsAt: Date | null, resolvedAt: Date) => add("Disk", "warning", {}, true, { startsAt, endsAt, resolvedAt });
    // Hermano learned late that this one had ended.
    const short = lasting(at(0), at(1), at(50));
    const long = lasting(at(0), null, at(30));
    const middle = lasting(at(20), at(30), at(40));
    const twin = lasting(at(30), at(40), at(40));

    expect((await list({ sort: "lasted", order: "asc" })).ids).toEqual([short, twin, middle, long]);
    expect((await list({ sort: "lasted", order: "desc" })).ids).toEqual([long, twin, middle, short]);
    expect((await list({ sort: "resolved", order: "asc" })).ids).toEqual([long, twin, middle, short]);
    const byDefault: Record<string, string>[] = [{}, { sort: "resolved" }, { sort: "toString", order: "up" }, { order: "DESC" }];
    for (const query of byDefault) expect((await list(query)).ids).toEqual([short, twin, middle, long]);
  });
});
