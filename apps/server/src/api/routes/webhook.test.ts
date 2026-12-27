import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { alerts, alertTriggers } from "../../db/schema.js";
import { PUSHOVER_ENV, report, setup, startGatedLlm, stubPushover } from "../../delegate/builtin.test-helpers.js";
import { getDelegationsForAlert } from "../../delegate/queries.js";

const STARTED = "2026-01-02T03:04:05.678Z";
const askWhere = { calls: [{ name: "ask_user", args: { questions: [{ question: "Where?" }] } }] };

/** One alert of a payload. A rule matches "Disk", and none matches "Other". */
const wa = (fingerprint: string, status: "firing" | "resolved" = "firing", { alertname = "Disk", startsAt = STARTED } = {}) => ({
  status,
  fingerprint,
  labels: { alertname },
  startsAt,
});
/** Can't be stored: its date is unreadable. */
const bad = wa("bad", "firing", { startsAt: "garbage" });

async function start(env: Record<string, string> = {}) {
  const gate = await startGatedLlm();
  const pushes = stubPushover();
  const s = setup(gate.llm, { env: { ...PUSHOVER_ENV, ...env } });
  s.addRule();
  const post = async (...payload: object[]) => {
    const response = await s.app.inject({ method: "POST", url: "/api/webhook", payload: { alerts: payload } });
    return { status: response.statusCode, body: response.json() };
  };
  const episodes = (fingerprint: string) => s.db.select().from(alerts).where(eq(alerts.fingerprint, fingerprint)).orderBy(alerts.id).all();
  return { ...s, ...gate, answerTurn: gate.answer, post, episodes, titles: () => pushes.map((push) => push.get("title")) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/webhook", () => {
  it("answers with what it did to the alerts", async () => {
    const s = await start();
    await s.post(wa("a"), wa("b", "firing", { alertname: "Other" }));
    expect(await s.post(wa("a", "resolved"), wa("b", "firing", { alertname: "Other" }), wa("c"))).toEqual({ status: 200, body: { created: 1, updated: 1, resolved: 1 } });
  });

  describe.each([
    ["before", (good: object[]) => [...good, bad]],
    ["after", (good: object[]) => [bad, ...good]],
  ])("with an alert that can't be stored, for the alerts %s it", (_, payloadOf) => {
    it("still does everything, and asks for a retry", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const s = await start({ HERMANO_PER_RULE_MAX_PARALLEL_RUNS: "3" });
      const asked = await s.fire("asked");
      await s.asking("asked");
      s.answerTurn("asked", askWhere);
      await s.awaitingInput(asked);

      const { status, body } = await s.post(...payloadOf([wa("new"), wa("asked", "resolved"), wa("unmanaged", "firing", { alertname: "Other" })]));

      expect(status).toBe(500);
      expect(body).toEqual({ error: expect.stringContaining("1 of 4 alerts") });
      expect(logged.mock.calls.filter(([message]) => String(message).includes("bad"))).toHaveLength(1);
      expect(s.episodes("bad")).toEqual([]);
      await s.asking("new");
      expect(s.latest(asked)).toMatchObject({ outcome: "cancelled", summary: "alert resolved before input was given" });
      expect(s.titles()).toEqual(["❓ Disk needs your input", "🔥 Other"]);
    });

    it("repeats nothing that matters when the notification is retried", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const s = await start({ HERMANO_PER_RULE_MAX_PARALLEL_RUNS: "3" });
      await s.post(wa("gone", "firing", { alertname: "Other" }));
      const payload = payloadOf([wa("new"), wa("gone", "resolved", { alertname: "Other" }), wa("unmanaged", "firing", { alertname: "Other" }), wa("unseen", "resolved")]);

      for (let attempt = 0; attempt < 3; attempt++) expect((await s.post(...payload)).status).toBe(500);

      await s.asking("new");
      for (const fingerprint of ["new", "gone", "unmanaged", "unseen"]) expect(s.episodes(fingerprint)).toHaveLength(1);
      const [alert] = s.episodes("new");
      expect(getDelegationsForAlert(s.db, alert!.id)).toHaveLength(1);
      expect(s.titles()).toEqual(["🔥 Other", "✅ Other resolved", "🔥 Other"]);
      // Each attempt counts as a notification of an alert that is firing.
      expect(s.db.select().from(alertTriggers).where(eq(alertTriggers.alertId, alert!.id)).all()).toHaveLength(3);
      s.answerTurn("new", report());
      expect((await s.finished(alert!.id)).outcome).toBe("resolved");
    });
  });
});

describe("a notification with several changes that depend on each other", () => {
  it("ends the old episode's delegation and starts the new one's when an alert resolved and fired again", async () => {
    const s = await start();
    const first = await s.fire("a");
    await s.asking("a");
    s.answerTurn("a", askWhere);
    await s.awaitingInput(first);

    const again = wa("a", "firing", { startsAt: "2026-01-03T00:00:00Z" });
    const resolved = { ...wa("a", "resolved"), startsAt: s.episodes("a")[0]!.startsAt.toISOString() };
    expect(await s.post(resolved, again)).toEqual({ status: 200, body: { created: 1, updated: 0, resolved: 1 } });

    await s.asking("a");
    const second = s.episodes("a")[1]!.id;
    expect(s.latest(first)).toMatchObject({ outcome: "cancelled", summary: "alert resolved before input was given" });
    expect(s.latest(second)).toMatchObject({ state: "running", outcome: null });

    // A retry must not take the resolved one for the end of the new episode.
    await s.post(resolved, again);
    expect(s.episodes("a").map(({ resolvedAt }) => resolvedAt !== null)).toEqual([true, false]);
    expect(s.latest(second)).toMatchObject({ state: "running", outcome: null });
  });

  it("tells about them in the order they happened", async () => {
    const s = await start();
    await s.post(wa("a", "firing", { alertname: "Other" }));
    await s.post(wa("a", "resolved", { alertname: "Other" }), wa("a", "firing", { alertname: "Other", startsAt: "2026-01-03T00:00:00Z" }));
    expect(s.titles()).toEqual(["🔥 Other", "✅ Other resolved", "🔥 Other"]);
  });

  it("resolves an active alert whose start Alertmanager has moved to that of an earlier episode", async () => {
    // Two Prometheus replicas can see an alert start at slightly different times, and Alertmanager goes by the earliest it knows of.
    const s = await start();
    const other = (status: "firing" | "resolved", startsAt = STARTED) => wa("a", status, { alertname: "Other", startsAt });
    await s.post(other("firing"));
    await s.post(other("resolved"));
    await s.post(other("firing", "2026-01-02T03:04:20.000Z"));
    await s.post(other("firing"));
    await s.post(other("resolved"));

    expect(s.episodes("a").map((episode) => episode.resolvedAt !== null)).toEqual([true, true]);
    expect(s.titles().filter((title) => title?.includes("✅"))).toHaveLength(2);
  });

  it("recognises a late repeat of a resolved whose start had moved", async () => {
    const s = await start();
    const moved = "2026-01-02T03:04:20.000Z";
    await s.post(wa("a"));
    await s.post(wa("a", "firing", { startsAt: moved }));
    await s.post(wa("a", "resolved", { startsAt: moved }));
    await s.post(wa("a", "firing", { startsAt: "2026-01-02T04:00:00.000Z" }));
    await s.post(wa("a", "resolved", { startsAt: moved }));

    expect(s.episodes("a").map((episode) => episode.resolvedAt !== null)).toEqual([true, false]);
  });

  it("never starts the run of an alert that fired and resolved", async () => {
    const s = await start();
    await s.post(wa("a"), wa("a", "resolved"), wa("b"));
    await s.asking("b");
    expect(s.latest(s.episodes("a")[0]!.id)).toMatchObject({ outcome: "cancelled", summary: "alert resolved before the run started", dispatchedAt: null });
    expect(s.llm.requests).toHaveLength(1);
  });

  it("gives the slots of a rule to its alerts in their order, after those already waiting", async () => {
    const s = await start();
    await s.post(wa("a"), wa("b"), wa("c"));
    await s.asking("a");
    // The resolved one gives up its place in the queue, and the new one goes to the end.
    await s.post(wa("d"), wa("b", "resolved"));
    s.answerTurn("a", report());
    await s.asking("c");
    expect(await s.statuses()).toEqual({ a: "resolved", b: "cancelled", c: "running", d: "pending (waits: rule)" });
    s.answerTurn("c", report());
    await s.asking("d");
  });
});
