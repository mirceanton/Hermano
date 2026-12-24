import { connect, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PUSHOVER_ENV, running, setup, startLlm, startMcp, text, tool, type SetupOptions } from "./delegate/builtin.test-helpers.js";
import type { FakeLlm } from "./run/fake-llm.js";
import { shutDown } from "./shutdown.js";

const sockets: Socket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
});

/** An app that really listens, with a client that has connected but says nothing. */
async function listening(llm: FakeLlm, options?: SetupOptions) {
  const s = setup(llm, options);
  s.addRule();
  await s.app.listen({ port: 0, host: "127.0.0.1" });
  running.push({ stop: () => s.app.close() });
  const open = async () => {
    const socket = connect((s.app.server.address() as AddressInfo).port, "127.0.0.1");
    sockets.push(socket);
    await new Promise((resolve) => socket.once("connect", resolve));
    return socket;
  };
  await open();
  return { ...s, open };
}

const webhook = (fingerprint: string) =>
  JSON.stringify({ alerts: [{ status: "firing", fingerprint, labels: { alertname: "Disk" }, annotations: {}, startsAt: new Date().toISOString(), endsAt: "0001-01-01T00:00:00Z", generatorURL: "" }] });

/** Stops Pushover from answering until `answer` is called. */
function slowPushover() {
  let answer = () => {};
  const send = vi.fn(() => new Promise<Response>((resolve) => (answer = () => resolve(new Response("{}")))));
  vi.stubGlobal("fetch", send);
  return { send, answer: () => answer() };
}

describe("shutDown", () => {
  it("stops the runs at once, and doesn't wait for a client that keeps its connection open", async () => {
    const mcp = await startMcp({ tools: [tool("list")], onCall: () => text("ok") });
    const llm = await startLlm(...Array.from({ length: 2000 }, () => ({ calls: [{ name: "k8s__list" }] })));
    const s = await listening(llm, { servers: { k8s: { url: mcp.url } } });
    const alertId = await s.fire();
    await vi.waitFor(() => expect(llm.requests.length).toBeGreaterThan(2));

    const done = shutDown(s.app, s.db, { connectionGraceMs: 200 });
    const requests = llm.requests.length;
    const startedAt = Date.now();
    await done;

    expect(Date.now() - startedAt).toBeLessThan(1500);
    // At most a request that was just being sent.
    expect(llm.requests.length).toBeLessThanOrEqual(requests + 1);
    expect(s.latest(alertId)).toMatchObject({ state: "running", outcome: null });
    expect(s.app.server.listening).toBe(false);
  });

  it("doesn't start a run for a request that finishes meanwhile", async () => {
    const llm = await startLlm();
    const s = await listening(llm);
    const body = webhook("late");
    const socket = await s.open();
    const received = new Promise((resolve) => s.app.server.once("request", resolve));
    socket.write(`POST /api/webhook HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`);
    await received;
    const response = new Promise<string>((resolve) => socket.once("data", (data) => resolve(String(data))));

    const done = shutDown(s.app, s.db, { connectionGraceMs: 500 });
    socket.write(body);

    expect(await response).toMatch(/^HTTP\/1.1 200/);
    await done;
    expect(s.latest(1)).toMatchObject({ state: "pending", outcome: null });
    expect(llm.requests).toEqual([]);
  });

  it("waits for a notification that is being sent, but not longer than its time limit", async () => {
    for (const answered of [true, false]) {
      const pushover = slowPushover();
      const s = await listening(await startLlm({ calls: [{ name: "ask_user", args: { questions: [{ question: "Where?" }] } }] }), { env: PUSHOVER_ENV });
      await s.fire();
      await vi.waitFor(() => expect(pushover.send).toHaveBeenCalledOnce());
      let over = false;

      const done = shutDown(s.app, s.db, { connectionGraceMs: 20, timeoutMs: answered ? 5000 : 200 }).then(() => (over = true));

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(over).toBe(false);
      if (answered) pushover.answer();
      await done;
      pushover.answer();
    }
  });
});
