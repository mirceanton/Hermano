import { describe, expect, it, vi } from "vitest";
import type { DelegationConversation, DelegationStreamUpdate } from "@hermano/shared";
import { report, running, setup, startLlm, startMcp, text, tool, type SetupOptions } from "./builtin.test-helpers.js";
import { delegations } from "../db/schema.js";
import type { FakeLlm } from "../run/fake-llm.js";
import { shutDown } from "../shutdown.js";
import { startSweeper } from "./delegate.js";

const delta = (fields: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta: fields, finish_reason }] });

/** A chunk that is sent when `open` is called. */
function gate(chunk?: unknown) {
  let open = () => {};
  const chunkWhenOpen = new Promise((resolve) => (open = () => resolve(chunk)));
  return { chunk: chunkWhenOpen, open };
}

async function listening(llm: FakeLlm, options?: SetupOptions) {
  const s = setup(llm, options);
  s.addRule();
  await s.app.listen({ port: 0, host: "127.0.0.1" });
  running.push({ stop: () => s.app.close() });
  const address = s.app.server.address() as { port: number };
  /** Watches an alert's delegation like the web app does. */
  const watch = async (alertId: number) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/delegations/${s.latest(alertId).id}/events`);
    const view = { conversation: null as DelegationConversation | null, live: null as { reasoning: string; text: string; tools: string[] } | null, raw: "", ended: false, response };
    void (async () => {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const bytes of response.body!) {
        const received = decoder.decode(bytes, { stream: true });
        view.raw += received;
        const messages = (rest + received).split("\n\n");
        rest = messages.pop()!;
        for (const message of messages.filter((m) => m.startsWith("data: "))) {
          const { conversation, live } = JSON.parse(message.slice(6)) as DelegationStreamUpdate;
          if (conversation) view.conversation = conversation;
          if (live !== undefined) view.live = live && { reasoning: (live.append ? view.live!.reasoning : "") + live.reasoning, text: (live.append ? view.live!.text : "") + live.text, tools: live.tools };
        }
      }
      view.ended = true;
    })().catch(() => (view.ended = true));
    return view;
  };
  return { ...s, watch };
}

const eventually = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 5 });

describe("a delegation's event stream", () => {
  it("shows a turn while it is written, then the stored conversation, and ends with the delegation", async () => {
    const more = gate(delta({ content: " logs" }));
    const end = gate(delta({}, "stop"));
    const llm = await startLlm({ chunks: [delta({ reasoning_content: "Hm" }), delta({ content: "Checking" }), more.chunk, end.chunk] }, report());
    const s = await listening(llm);
    const alertId = await s.fire();
    const view = await s.watch(alertId);
    expect(view.response.headers.get("content-type")).toBe("text/event-stream");

    await eventually(() => expect(view.live).toEqual({ reasoning: "Hm", text: "Checking", tools: [] }));
    expect(view.conversation!.entries).toHaveLength(1);
    more.open();
    await eventually(() => expect(view.live!.text).toBe("Checking logs"));
    // Someone who comes later sees all of it.
    const late = await s.watch(alertId);
    await eventually(() => expect(late.live).toEqual(view.live));
    end.open();
    await eventually(() => expect(view.ended).toBe(true));
    expect(view.live).toBeNull();
    expect(view.conversation!.delegation).toMatchObject({ state: "finished", outcome: "resolved" });
    expect(view.conversation!.entries).toEqual(await s.conversation(alertId));
    expect(view.raw.match(/Checking"/g)!.length).toBe(1);
  });

  it("shows a request for approval, and what follows from the decision", async () => {
    const mcp = await startMcp({ tools: [tool("restart")], onCall: () => text("ok") });
    const llm = await startLlm({ calls: [{ name: "k8s__restart" }] }, report());
    const s = await listening(llm, { servers: { k8s: { url: mcp.url } }, defaultPolicy: "ask" });
    const alertId = await s.fire();
    const view = await s.watch(alertId);
    await eventually(() => expect(view.conversation!.pendingRequests).toHaveLength(1));
    const request = view.conversation!.pendingRequests[0]!;
    if (request.type !== "approval_request") throw new Error("not an approval");
    await s.decide(alertId, [{ id: request.tools[0]!.id, approved: true }]);
    await eventually(() => expect(view.conversation!.delegation.outcome).toBe("resolved"));
    expect(view.conversation!.pendingRequests).toEqual([]);
  });

  it("shows at once that the sweeper has ended the delegation", async () => {
    const s = await listening(await startLlm({ hang: true }));
    const view = await s.watch(await s.fire());
    await eventually(() => expect(view.conversation?.delegation.state).toBe("running"));
    s.db.update(delegations).set({ dispatchedAt: new Date(0) }).run();
    running.push({ stop: startSweeper(s.db, s.config, { intervalMs: 5 }) });
    // The regular check for changes nobody announced would only come after 5 seconds.
    await vi.waitFor(() => expect(view.ended).toBe(true), { timeout: 2000, interval: 5 });
    expect(view.conversation!.delegation).toMatchObject({ state: "finished", outcome: "timed_out" });
  });

  it("never shows a part of a secret", async () => {
    const more = gate(delta({ content: "secret, and more" }));
    const end = gate(delta({}, "stop"));
    const llm = await startLlm({ chunks: [delta({ content: "The key is llm-" }), more.chunk, end.chunk] }, report());
    const s = await listening(llm);
    const view = await s.watch(await s.fire());
    await eventually(() => expect(view.live?.text).toBe("The key is "));
    more.open();
    await eventually(() => expect(view.live?.text).toBe("The key is ${LLM_KEY}, and more"));
    end.open();
    await eventually(() => expect(view.ended).toBe(true));
    expect(view.raw).not.toContain("llm-");
  });

  it("drops what a failed attempt wrote", async () => {
    const fail = gate({ error: { message: "bad request", code: 400 } });
    const llm = await startLlm({ chunks: [delta({ content: "Let me" }), fail.chunk] });
    const s = await listening(llm);
    const view = await s.watch(await s.fire());
    await eventually(() => expect(view.live?.text).toBe("Let me"));
    fail.open();
    await eventually(() => expect(view.ended).toBe(true));
    expect(view.live).toBeNull();
    expect(view.conversation!.delegation.outcome).toBe("failed");
  });

  it("ends at once for a delegation that has finished, and doesn't exist for an unknown one", async () => {
    const s = await listening(await startLlm(report()));
    const alertId = await s.fire();
    await s.finished(alertId);
    const view = await s.watch(alertId);
    await eventually(() => expect(view.ended).toBe(true));
    expect(view.conversation!.delegation.state).toBe("finished");
    expect((await s.app.inject({ url: "/api/delegations/999/events" })).statusCode).toBe(404);
  });

  it("says at first that nothing is being written, so that a client drops what it has", async () => {
    const s = await listening(await startLlm({ hang: true }));
    const view = await s.watch(await s.fire());
    await eventually(() => expect(view.conversation).not.toBeNull());
    expect(JSON.parse(view.raw.match(/^data: (.*)$/m)![1]!)).toMatchObject({ live: null });
  });

  it("doesn't hold up a shutdown", async () => {
    const s = await listening(await startLlm({ hang: true }));
    const view = await s.watch(await s.fire());
    await eventually(() => expect(view.conversation).not.toBeNull());
    const startedAt = Date.now();
    await shutDown(s.app, s.db);
    expect(Date.now() - startedAt).toBeLessThan(1500);
    await eventually(() => expect(view.ended).toBe(true));
  });
});
