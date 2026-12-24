import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseProfilesConfig } from "../profiles/config.js";
import { offeredToolName, RunTools } from "./tools.js";

const running: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
});

describe("offeredToolName", () => {
  it("is always valid, and unique per server and tool", () => {
    const pairs: [string, string][] = [
      ["k8s", "pods_list"],
      ["k8s", "pods.list"],
      ["k8s", "pods list"],
      ["a__b", "c"],
      ["a", "b__c"],
      ["a_", "b"],
      ["a", "_b"],
      ["prod cluster", "x"],
      ["prod.cluster", "x"],
      ["k8s", "x".repeat(100)],
      ["k8s", "x".repeat(101)],
    ];
    const names = pairs.map(([server, tool]) => offeredToolName(server, tool));
    expect(names[0]).toBe("k8s__pods_list");
    for (const name of names) expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(new Set(names).size).toBe(pairs.length);
  });
});

describe("RunTools", () => {
  it("never repeats a call that the server got, even if it fails while its request is still open", async () => {
    let received = 0;
    let events: ServerResponse | undefined;
    // Leaves the request of a call open, and sends an invalid result for it on the session's own event stream.
    const server = createServer((req, res) => {
      const send = (message: object) => JSON.stringify({ jsonrpc: "2.0", ...message });
      if (req.method === "GET") {
        events = res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        return;
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        const { id, method, params } = JSON.parse(body || "{}") as { id?: number; method?: string; params?: { protocolVersion: string } };
        const reply = (result: object) => res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s" }).end(send({ id, result }));
        if (method === "initialize") reply({ protocolVersion: params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "odd", version: "1" } });
        else if (method === "tools/list") reply({ tools: [{ name: "delete", inputSchema: { type: "object" } }] });
        else if (method === "tools/call") {
          received++;
          while (!events) await new Promise((resolve) => setImmediate(resolve));
          events.write(`data: ${send({ id, result: { content: "not a list" } })}\n\n`);
        } else res.writeHead(202).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    running.push(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });
    const config = parseProfilesConfig(
      `
llms: { g: { baseUrl: "http://g.test" } }
mcpServers: { odd: { url: "http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp" } }
profiles: { p: { default: true, llm: g, model: m, systemPrompt: x, defaultPolicy: allow, mcpServers: { odd: {} } } }`,
      {},
    );
    const { signal } = new AbortController();
    const tools = await RunTools.connect(config, config.profiles.get("p")!, signal, { patient: false });
    running.unshift(() => tools.close());
    const access = tools.access("odd__delete");
    if ("refused" in access) throw new Error(access.refused);

    await expect(access.call({}, signal)).rejects.toThrow("the server sent an invalid response; the call may still have taken effect");
    expect(received).toBe(1);
  });
});
