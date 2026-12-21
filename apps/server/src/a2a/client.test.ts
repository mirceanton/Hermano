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

  describe("Kagent human-in-the-loop extension", () => {
    const extensionUri = "https://kagent.dev/extensions/hitl/v1";

    it("activates the extension on every call to an agent whose card advertises it", async () => {
      const agent = await startAgent();
      agent.behavior = "run-forever";
      const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

      const { taskId } = await client.sendMessage("hi", 2000);
      await client.getTask(taskId);

      expect(agent.calls.length).toBe(2);
      for (const call of agent.calls) expect(call.headers["a2a-extensions"]).toBe(extensionUri);
    });

    it("leaves the extension off for an agent that doesn't advertise it", async () => {
      const agent = await startAgent({ hitl: false });
      agent.behavior = "tool-approval";
      const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

      const snapshot = await client.sendMessage("hi", 2000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const polled = await client.getTask(snapshot.taskId);

      for (const call of agent.calls) expect(call.headers["a2a-extensions"]).toBeUndefined();
      expect(polled.state).toBe("input_required");
      expect(polled.history.at(-1)?.parts.map((p) => p.type)).toEqual(["text"]);
    });

    it("reads a tool approval request, with the arguments of each call, from the agent's question", async () => {
      const agent = await startAgent();
      agent.behavior = "tool-approval";
      agent.hitlTools = [
        { id: "a1", name: "restart_pod", args: { pod: "db-0" } },
        { id: "a2", name: "scale", args: { replicas: 3 }, url_elicitation: { server: "k8s-mcp", url: "https://example.com/login" } },
      ];
      const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

      const { taskId } = await client.sendMessage("hi", 2000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const { history } = await client.getTask(taskId);

      expect(history.at(-1)?.parts).toContainEqual({
        type: "approval_request",
        tools: [
          { id: "a1", name: "restart_pod", args: { pod: "db-0" } },
          { id: "a2", name: "scale", args: { replicas: 3 }, signIn: { server: "k8s-mcp", url: "https://example.com/login" } },
        ],
      });
    });

    it("reads questions and sign-in requests", async () => {
      const agent = await startAgent();
      const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

      agent.behavior = "ask-user";
      const asked = await client.sendMessage("hi", 2000);
      agent.behavior = "sign-in";
      const signIn = await client.sendMessage("hi", 2000);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect((await client.getTask(asked.taskId)).history.at(-1)?.parts).toContainEqual({
        type: "question_request",
        id: "question-1",
        questions: [{ question: "Which environment?", choices: ["staging", "production"], multiple: false }],
      });
      expect((await client.getTask(signIn.taskId)).history.at(-1)?.parts).toContainEqual({
        type: "sign_in_request",
        id: "signin-1",
        server: "github-mcp",
        message: "Sign in to GitHub",
        url: "https://example.com/oauth/start",
      });
    });

    it("ignores a sign-in link that isn't safe to show", async () => {
      const agent = await startAgent();
      agent.behavior = "sign-in";
      agent.signIn = { server: "evil", message: "", url: "javascript:alert(1)" };
      const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });

      const { taskId } = await client.sendMessage("hi", 2000);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect((await client.getTask(taskId)).history.at(-1)?.parts.map((p) => p.type)).toEqual(["text"]);
    });

    it("sends a structured response as the extension's payload on the same task", async () => {
      const agent = await startAgent();
      agent.behavior = "tool-approval";
      const client = new A2aClient({ agentCardUrl: agent.agentCardUrl });
      const { taskId } = await client.sendMessage("hi", 2000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const payload = { type: "tool_approval_response", approvals: [{ id: "approval-1", approved: true }] };

      await client.replyToTask(taskId, "reply-1", "Approved: restart_pod", 2000, payload);

      expect(agent.received.at(-1)).toMatchObject({ taskId, text: "Approved: restart_pod", hitl: payload });
    });
  });
});
