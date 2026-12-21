import { afterEach, describe, expect, it } from "vitest";
import { A2aClient, A2aSendTimeoutError } from "./client.js";
import { FakeA2aServer, type FakeA2aServerOptions } from "./fake-server.js";

const servers: FakeA2aServer[] = [];

async function startAgent(options?: FakeA2aServerOptions): Promise<FakeA2aServer> {
  const server = await new FakeA2aServer(options).start();
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

describe("A2aClient", () => {
  it("sends the message without waiting and returns the task", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

    const snapshot = await client.sendMessage("alert text", 2000);

    expect(snapshot.taskId).not.toBe("");
    expect(["submitted", "working"]).toContain(snapshot.state);
    expect(agent.received.map((m) => m.text)).toEqual(["alert text"]);
  });

  it("sends the A2A-Version header on every call, so a strict agent accepts it", async () => {
    const agent = await startAgent({ requireVersionHeader: true });
    agent.behavior = "run-forever";
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

    const { taskId } = await client.sendMessage("hi", 2000);
    await client.getTask(taskId);
    await client.cancelTask(taskId);

    expect(agent.calls.map((c) => c.method)).toEqual(["SendMessage", "GetTask", "CancelTask"]);
    for (const call of agent.calls) expect(call.headers["a2a-version"]).toMatch(/^1\./);
  });

  it("starts a fresh context for every message", async () => {
    const agent = await startAgent();
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

    await client.sendMessage("first", 2000);
    await client.sendMessage("second", 2000);

    const [first, second] = agent.received;
    expect(first!.contextId).not.toBe("");
    expect(first!.contextId).not.toBe(second!.contextId);
  });

  it("authenticates with the bearer token", async () => {
    const agent = await startAgent({ token: "s3cret" });
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl, headers: { Authorization: "Bearer s3cret" } });
    await expect(client.sendMessage("hi", 2000)).resolves.toMatchObject({ taskId: expect.any(String) });

    const wrong = new A2aClient({ agentCardUrl: agent.agentCardUrl, headers: { Authorization: "Bearer nope" } });
    await expect(wrong.sendMessage("hi", 2000)).rejects.toThrow();
  });

  it("sends its fixed headers on every request", async () => {
    const agent = await startAgent();
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl, headers: { "X-Api-Key": "k-123" } });

    const sent = await client.sendMessage("hi", 2000);
    await client.getTask(sent.taskId);

    expect(agent.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of agent.calls) expect(call.headers["x-api-key"]).toBe("k-123");
  });

  it("reports a task that has already finished in the send response", async () => {
    const agent = await startAgent();
    agent.behavior = "already-complete";
    agent.reply = "nothing to do";

    const snapshot = await new A2aClient({ agentCardUrl: agent.agentCardUrl }).sendMessage("hi", 2000);

    expect(snapshot).toMatchObject({ state: "completed", lastMessage: "nothing to do" });
    expect(snapshot.taskId).not.toBe("");
  });

  it("fails with A2aSendTimeoutError when the agent blocks instead of returning a task", async () => {
    const agent = await startAgent();
    agent.hangSend = true;

    await expect(new A2aClient({ agentCardUrl: agent.agentCardUrl }).sendMessage("hi", 100)).rejects.toBeInstanceOf(A2aSendTimeoutError);
  });

  it("polls a task through to completion with the agent's last message", async () => {
    const agent = await startAgent();
    agent.workMs = 50;
    agent.reply = "restarted the pod";
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

    const { taskId } = await client.sendMessage("hi", 2000);
    expect((await client.getTask(taskId)).state).toBe("working");

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await client.getTask(taskId)).toMatchObject({ taskId, state: "completed", lastMessage: "restarted the pod" });
  });

  it.each([
    ["fail", "failed"],
    ["reject", "rejected"],
  ] as const)("maps a %s task to the %s state", async (behavior, state) => {
    const agent = await startAgent();
    agent.behavior = behavior;
    agent.reply = "no luck";
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

    const { taskId } = await client.sendMessage("hi", 2000);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(await client.getTask(taskId)).toMatchObject({ state, lastMessage: "no luck" });
  });

  it("cancels a running task", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

    const { taskId } = await client.sendMessage("hi", 2000);
    await client.cancelTask(taskId);

    expect(agent.canceledTaskIds).toEqual([taskId]);
    expect((await client.getTask(taskId)).state).toBe("canceled");
  });

  it("rejects when the agent refuses to cancel", async () => {
    const agent = await startAgent();
    agent.behavior = "run-forever";
    agent.cancelRefused = true;
    const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

    const { taskId } = await client.sendMessage("hi", 2000);

    await expect(client.cancelTask(taskId)).rejects.toThrow();
  });
});
