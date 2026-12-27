import type { AlertListItem, DelegationConversation, Paginated } from "@hermano/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createTestDb } from "../db/test-helpers.js";
import { loadConfig } from "../config.js";
import { delegations } from "../db/schema.js";
import { report, setup, startGatedLlm, startMcp, text, tool } from "../delegate/builtin.test-helpers.js";
import { deleteRule } from "../rules/queries.js";
import { updateSettingsRow } from "../settings/queries.js";
import { processWebhook } from "../ingest/ingest.js";
import type { WebhookPayload } from "../ingest/payload.js";
import { getAlertDetail, listActiveAlerts, listResolvedAlerts } from "./queries.js";

function firingPayload(fingerprint: string, alertname: string): WebhookPayload {
  return {
    status: "firing",
    alerts: [
      {
        status: "firing",
        labels: { alertname, severity: "critical" },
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

const config = loadConfig({ HERMANO_DATABASE_PATH: "/data/hermano.sqlite3" });

describe("episode grouping", () => {
  it("gives a never-recurred alert an episodeCount of 1 and no related episodes", () => {
    const db = createTestDb();

    processWebhook(db, config, firingPayload("fp1", "TestAlert"));
    processWebhook(db, config, resolvedPayload("fp1", "TestAlert"));

    const { data } = listResolvedAlerts(db, config, 1);
    expect(data).toHaveLength(1);
    expect(data[0]!.episodeCount).toBe(1);

    const detail = getAlertDetail(db, config, data[0]!.id);
    expect(detail?.relatedEpisodes).toEqual([]);
  });

  it("counts every fire/resolve cycle for the same fingerprint as a distinct, linked episode", () => {
    const db = createTestDb();

    // Fires, resolves, fires again, resolves again, fires a third time (still active).
    processWebhook(db, config, firingPayload("fp1", "OOMKilled"));
    processWebhook(db, config, resolvedPayload("fp1", "OOMKilled"));
    processWebhook(db, config, firingPayload("fp1", "OOMKilled"));
    processWebhook(db, config, resolvedPayload("fp1", "OOMKilled"));
    processWebhook(db, config, firingPayload("fp1", "OOMKilled"));

    const { data, total } = listResolvedAlerts(db, config, 1);
    expect(total).toBe(2);
    // Every resolved episode reports the true fingerprint-wide episode count, not just its own.
    expect(data.every((row) => row.episodeCount === 3)).toBe(true);

    const firstEpisode = data[data.length - 1]!;
    const detail = getAlertDetail(db, config, firstEpisode.id);
    expect(detail?.relatedEpisodes).toHaveLength(2);
    // The still-firing third episode is included among the related episodes too.
    expect(detail?.relatedEpisodes.some((ep) => ep.resolvedAt === null)).toBe(true);
  });

  it("does not link episodes of a different fingerprint even with the same alert name", () => {
    const db = createTestDb();

    processWebhook(db, config, firingPayload("fp1", "OOMKilled"));
    processWebhook(db, config, resolvedPayload("fp1", "OOMKilled"));
    processWebhook(db, config, firingPayload("fp2", "OOMKilled"));
    processWebhook(db, config, resolvedPayload("fp2", "OOMKilled"));

    const { data } = listResolvedAlerts(db, config, 1);
    expect(data.every((row) => row.episodeCount === 1)).toBe(true);
  });
});

describe("the latest delegation of an alert", () => {
  const HOUR = 3_600_000;
  const question = { name: "ask_user", args: { questions: [{ question: "Where?", choices: ["here", "there"] }] } };

  /** The app with a rule, an MCP server with a tool that needs approval and one that doesn't, and an alert whose run waits for its first turn. */
  async function withRun() {
    const mcp = await startMcp({ tools: [tool("look"), tool("restart")], onCall: () => text("done") });
    const gate = await startGatedLlm();
    const s = setup(gate.llm, { servers: { k8s: { url: mcp.url, tools: "restart: ask" } } });
    const rule = s.addRule();
    const alertId = await s.fire();
    await gate.asking("fp");
    const summary = async () => (await s.app.inject({ url: "/api/alerts" })).json<Paginated<AlertListItem>>().data[0]!.latestDelegation!;
    return { ...s, rule, alertId, summary, asking: () => gate.asking("fp"), turn: (turn: Parameters<typeof gate.answer>[1]) => gate.answer("fp", turn) };
  }

  it("names its rule, as long as that exists", async () => {
    const { db, rule, summary } = await withRun();
    expect(await summary()).toMatchObject({ ruleId: rule.id, ruleName: "disks" });
    deleteRule(db, rule.id);
    expect(await summary()).toMatchObject({ ruleId: null, ruleName: "disks" });
  });

  it("names the tool called last until it has finished, then what to follow up on", async () => {
    const { alertId, summary, asking, turn, finished } = await withRun();
    expect(await summary()).toMatchObject({ lastTool: null, followUp: null, pendingInput: null });

    turn({ calls: [{ name: "k8s__nope" }, { name: "k8s__look" }] });
    await asking();
    expect((await summary()).lastTool).toBe("k8s__look");

    turn(report({ follow_up: "Buy a disk" }));
    await finished(alertId);
    expect(await summary()).toMatchObject({ lastTool: null, followUp: "Buy a disk", pendingInput: null });
  });

  it("has what a person needs to answer, until everything is answered", async () => {
    const { app, alertId, latest, summary, asking, turn, awaitingInput, answer, approveAll } = await withRun();
    turn({ content: "Having a look.", calls: [{ name: "k8s__look" }] });
    await asking();
    turn({ content: "\n The pod is stuck.\n", calls: [{ name: "k8s__restart", args: { ns: "web" } }, question] });
    await awaitingInput(alertId);

    const { pendingRequests } = (await app.inject({ url: `/api/delegations/${latest(alertId).id}/conversation` })).json<DelegationConversation>();
    expect(pendingRequests).toMatchObject([{ type: "question_request" }, { type: "approval_request", tools: [{ name: "k8s__restart", args: { ns: "web" } }] }]);
    const answerBy = latest(alertId).awaitingSince!.getTime() + 24 * HOUR;
    expect(await summary()).toMatchObject({ state: "awaiting_input", lastTool: "ask_user", pendingInput: { requests: pendingRequests, explanation: "The pod is stuck.", answerBy } });

    await answer(alertId, pendingRequests[0]!.type === "question_request" ? pendingRequests[0]!.id : undefined, [["here"]]);
    expect((await summary()).pendingInput).toEqual({ requests: pendingRequests.slice(1), explanation: "The pod is stuck.", answerBy });

    await approveAll(alertId);
    expect((await summary()).pendingInput).toBeNull();
  });

  it("has no explanation if the agent only asked, and says until when by the timeout in force", async () => {
    const { db, config, alertId, latest, turn, awaitingInput } = await withRun();
    turn({ content: "  ", calls: [question] });
    await awaitingInput(alertId);
    const since = latest(alertId).awaitingSince!.getTime();
    const pendingInput = () => listActiveAlerts(db, config)[0]!.latestDelegation!.pendingInput!;
    expect(pendingInput()).toMatchObject({ explanation: null, answerBy: since + 24 * HOUR });

    updateSettingsRow(db, { awaitingInputTimeoutMs: 2 * HOUR });
    expect(pendingInput().answerBy).toBe(since + 2 * HOUR);

    // The rule's own, as it was when the alert was delegated.
    const { id, ruleSnapshot } = latest(alertId);
    db.update(delegations).set({ ruleSnapshot: { ...ruleSnapshot, awaitingInputTimeoutMs: HOUR } }).where(eq(delegations.id, id)).run();
    expect(pendingInput().answerBy).toBe(since + HOUR);
  });
});
