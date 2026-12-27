import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { FakeMcpServer } from "../mcp/fake-server.js";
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
  async function connect(tools: string) {
    const mcp = await new FakeMcpServer({ tools: ["delete", "never"].map((name) => ({ name, inputSchema: { type: "object" } })), onCall: () => ({ content: [{ type: "text", text: "done" }] }) }).start();
    const config = parseProfilesConfig(
      `
llms: { g: { baseUrl: "http://g.test" } }
mcpServers: { k8s: { url: "${mcp.url}" } }
profiles: { p: { default: true, llm: g, model: m, systemPrompt: x, defaultPolicy: allow, mcpServers: { k8s: { tools: { ${tools} } } } } }`,
      {},
    );
    const { signal } = new AbortController();
    const profile = config.profiles.get("p")!;
    const runTools = await RunTools.connect(config, profile, signal, { patient: false });
    running.push(() => runTools.close(), () => mcp.stop());
    return { mcp, tools: runTools, signal, settings: profile.mcpServers.get("k8s")! };
  }
  const RULES = "delete: [{ when: { kind: Job }, policy: allow }, { when: { kind: Pod }, policy: ask }], never: [{ when: { kind: Job }, policy: deny }]";

  it("applies rules by argument, and only offers tools that some call could use", async () => {
    const { mcp, tools, signal } = await connect(RULES);
    expect(tools.definitions().map((definition) => definition.function.name)).toEqual(["k8s__delete"]);
    expect(tools.access("k8s__delete", { kind: "Pod" })).toMatchObject({ needsApproval: true });
    expect(tools.access("k8s__delete", { kind: "Node" })).toEqual({ refused: expect.stringContaining("because of its arguments; it was not made.") });
    expect(tools.access("k8s__delete", null)).toEqual({ refused: "the arguments are not a valid JSON object" });
    expect(tools.access("k8s__never", { kind: "Job" })).toEqual({ refused: "this tool is not allowed by policy; it was not called" });

    const access = tools.access("k8s__delete", { kind: "Job", name: "a" });
    if ("refused" in access) throw new Error(access.refused);
    expect(access.needsApproval).toBe(false);
    expect(await access.call(signal)).toBe("done");
    expect(mcp.calls).toEqual([{ name: "delete", args: { kind: "Job", name: "a" } }]);
  });

  it("applies the rules again before a call is sent a second time", async () => {
    const { mcp, tools, signal, settings } = await connect(RULES);
    const access = tools.access("k8s__delete", { kind: "Job" });
    if ("refused" in access) throw new Error(access.refused);
    // The call can't be sent, and nor can a new connection be made. The rules come first even so.
    await mcp.stop();
    await new Promise((resolve) => setTimeout(resolve, 50)); // Until the client has seen its connections close.
    settings.delete = [{ when: { kind: "Pod" }, shownWhen: { kind: "Pod" }, policy: "allow" }];

    await expect(access.call(signal)).rejects.toThrow("because of its arguments");
    expect(mcp.calls).toEqual([]);
  });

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
    const access = tools.access("odd__delete", {});
    if ("refused" in access) throw new Error(access.refused);

    await expect(access.call(signal)).rejects.toThrow("the server sent an invalid response; the call may still have taken effect");
    expect(received).toBe(1);
  });
});
