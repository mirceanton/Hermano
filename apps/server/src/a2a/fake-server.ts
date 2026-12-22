import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { Role, TaskState, type AgentCard, type Message, type Task } from "@a2a-js/sdk";
import { TaskNotCancelableError } from "@a2a-js/sdk/errors";
import {
  AgentEvent,
  DefaultRequestHandler,
  InMemoryTaskStore,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
  type TaskStore,
} from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler, UserBuilder } from "@a2a-js/sdk/server/express";
import { HITL_EXTENSION_URI } from "./hitl.js";

/**
 * How the fake agent handles an incoming message:
 * - `complete`: works for `workMs`, then completes with `reply`;
 * - `fail` / `reject`: works for `workMs`, then fails (or rejects the task) with `reply`;
 * - `already-complete`: answers the send with a task that has already completed;
 * - `run-forever`: keeps working until the task is canceled;
 * - `input-required` / `auth-required`: stops working and asks `question`, waiting for a reply. The reply (a follow-up message on the same task) is handled as `complete`.
 * - `tool-approval` / `ask-user` / `sign-in`: like Kagent, waits on a human-in-the-loop request (`hitlTools`, `hitlQuestions`, `signIn`) — structured when the call activated the extension, else only its prose (`question`).
 */
export type FakeAgentBehavior =
  | "complete"
  | "fail"
  | "reject"
  | "already-complete"
  | "run-forever"
  | "input-required"
  | "auth-required"
  | "tool-approval"
  | "ask-user"
  | "sign-in";

export interface FakeA2aServerOptions {
  /** Answer 400 to any request without an `A2A-Version` header, like a strict agent. Default true. */
  requireVersionHeader?: boolean;
  /** When set, requests must carry `Authorization: Bearer <token>`, else 401. */
  token?: string;
  /** Decides per request whether its bearer token (undefined when absent) is accepted, else 401: for tokens that change, e.g. issued by a fake token endpoint. */
  acceptToken?: (bearerToken: string | undefined) => boolean;
  /** Advertise Kagent's human-in-the-loop extension on the agent card. Default true. */
  hitl?: boolean;
  /** The URL the agent card advertises for the JSON-RPC interface, instead of this server's own `/a2a`: an agent whose interface lives on another origin. */
  interfaceUrl?: string;
}

/** One message the fake agent says while working, as an agent runtime like Kagent would structure it. */
export type FakeStep =
  | { text: string }
  | { thought: string }
  | { toolCall: { id: string; name: string; args: unknown } }
  | { toolResult: { id: string; name: string; response: unknown } };

/** One message the fake agent was sent. */
export interface ReceivedMessage {
  text: string;
  contextId: string;
  taskId: string;
  /** The human-in-the-loop payload the message carried, if it declared the extension. */
  hitl?: unknown;
}

/**
 * A real A2A 1.0 JSON-RPC agent, built with the SDK's server side and
 * served on an ephemeral local port — what the delegation tests dispatch
 * against instead of a hand-rolled HTTP stub. Behaviour is switched per test
 * through the public fields below.
 */
export class FakeA2aServer {
  /** How the next messages are handled. */
  behavior: FakeAgentBehavior = "complete";
  /** How long `complete` / `fail` / `reject` pretend to work. */
  workMs = 0;
  /** The final message text for `complete` / `fail` / `reject` (and `already-complete`). */
  reply = "all done";
  /** What `input-required` / `auth-required` ask. */
  question = "Should I restart the database?";
  /** The tool calls `tool-approval` waits on. */
  hitlTools: { id: string; name: string; args: unknown; url_elicitation?: { server: string; url: string } }[] = [{ id: "approval-1", name: "restart_pod", args: { pod: "db-0" } }];
  /** The questions `ask-user` waits on. */
  hitlQuestions: { question: string; choices: string[]; multiple: boolean }[] = [{ question: "Which environment?", choices: ["staging", "production"], multiple: false }];
  /** The link `sign-in` waits on. */
  signIn = { server: "github-mcp", message: "Sign in to GitHub", url: "https://example.com/oauth/start" };
  /** Answer the next message that carries a human-in-the-loop response with this JSON-RPC error, like an agent that finds the decision invalid. */
  rejectNextDecision: string | undefined;
  /** Messages the agent says (each its own agent message in the task history) after starting work and before it finishes. */
  steps: FakeStep[] = [];
  /** Never answers `SendMessage` (until stop()), like an agent that ignores returnImmediately and blocks. */
  hangSend = false;
  /** Refuse `CancelTask` with a "task not cancelable" error. */
  cancelRefused = false;

  readonly received: ReceivedMessage[] = [];
  readonly canceledTaskIds: string[] = [];
  /** Every JSON-RPC call, by method name, with the request headers it arrived with. */
  readonly calls: { method: string; headers: Record<string, string | string[] | undefined> }[] = [];

  private server: Server | undefined;
  private store = new InMemoryTaskStore();
  private readonly cancelSignals = new Map<string, () => void>();
  private readonly releaseHangingSends: (() => void)[] = [];

  constructor(private readonly options: FakeA2aServerOptions = {}) {}

  /** URL of the agent card, which is what Hermano is configured with. */
  get agentCardUrl(): string {
    return `${this.baseUrl}/.well-known/agent-card.json`;
  }

  private baseUrl = "";

  callsTo(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  async start(): Promise<this> {
    const app = express();
    app.use(express.json());
    app.use(this.guard.bind(this));
    await new Promise<void>((resolve) => {
      this.server = app.listen(0, "127.0.0.1", () => resolve());
    });

    this.baseUrl = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;

    // The card advertises the port, so the handlers can only be built once it's known.
    const requestHandler = new DefaultRequestHandler(this.agentCard(), this.taskStore(), this.executor());
    app.use("/.well-known/agent-card.json", agentCardHandler({ agentCardProvider: requestHandler }));
    app.use("/a2a", jsonRpcHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication }));
    return this;
  }

  /** Drops every task, like an agent that restarted or expired them: GetTask answers "task not found" from then on. */
  forgetTasks(): void {
    this.store = new InMemoryTaskStore();
  }

  async stop(): Promise<void> {
    this.releaseHangingSends.forEach((release) => release());
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  /** Forwards to the current store, so forgetTasks() can swap it under the running handler. */
  private taskStore(): TaskStore {
    return {
      save: (task, context) => this.store.save(task, context),
      load: (taskId, context) => this.store.load(taskId, context),
      list: (params, context) => this.store.list(params, context),
    };
  }

  private agentCard(): AgentCard {
    return {
      name: "fake-agent",
      description: "A scripted A2A agent for tests",
      supportedInterfaces: [{ url: this.options.interfaceUrl ?? `${this.baseUrl}/a2a`, protocolBinding: "JSONRPC", tenant: "", protocolVersion: "1.0" }],
      provider: undefined,
      version: "1.0.0",
      capabilities: {
        streaming: false,
        pushNotifications: false,
        extensions: this.options.hitl === false ? [] : [{ uri: HITL_EXTENSION_URI, description: "Human approval and user input", required: false, params: undefined }],
      },
      securitySchemes: {},
      securityRequirements: [],
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [],
      signatures: [],
    };
  }

  /** Records JSON-RPC calls and enforces the header / token / hang options. */
  private async guard(req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
    if (this.options.requireVersionHeader !== false && !req.header("A2A-Version")) {
      res.status(400).json({ error: "missing A2A-Version header" });
      return;
    }
    if (this.options.token && req.header("Authorization") !== `Bearer ${this.options.token}`) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    if (this.options.acceptToken && !this.options.acceptToken(req.header("Authorization")?.replace(/^Bearer /, ""))) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const method: unknown = req.body?.method;
    if (typeof method === "string") {
      this.calls.push({ method, headers: req.headers });
      if (method === "SendMessage" && this.rejectNextDecision && req.body?.params?.message?.metadata?.[HITL_EXTENSION_URI]) {
        const message = this.rejectNextDecision;
        this.rejectNextDecision = undefined;
        res.json({ jsonrpc: "2.0", id: req.body.id, error: { code: -32602, message } });
        return;
      }
      if (method === "SendMessage" && this.hangSend) {
        await new Promise<void>((resolve) => this.releaseHangingSends.push(resolve));
        return;
      }
    }
    next();
  }

  private executor(): AgentExecutor {
    return {
      execute: (context, bus) => this.execute(context, bus),
      cancelTask: async (taskId, bus) => {
        this.canceledTaskIds.push(taskId);
        if (this.cancelRefused) throw new TaskNotCancelableError();
        this.cancelSignals.get(taskId)?.();
        bus.publish(AgentEvent.statusUpdate({ taskId, contextId: "", status: status(TaskState.TASK_STATE_CANCELED), metadata: undefined }));
        bus.finished();
      },
    };
  }

  /** The payload of the request a human-in-the-loop behavior waits on, in Kagent's wire format. */
  private hitlRequest(behavior: "tool-approval" | "ask-user" | "sign-in"): Record<string, unknown> {
    switch (behavior) {
      case "tool-approval":
        return { type: "tool_approval_request", tools: this.hitlTools.map((tool) => ({ call_id: tool.id, ...tool })) };
      case "ask-user":
        return { type: "ask_user_request", id: "question-1", questions: this.hitlQuestions };
      case "sign-in":
        return { type: "url_elicitation_request", id: "signin-1", ...this.signIn };
    }
  }

  private async execute(context: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId } = context;
    const hitl = context.userMessage.extensions.includes(HITL_EXTENSION_URI) ? context.userMessage.metadata?.[HITL_EXTENSION_URI] : undefined;
    this.received.push({ text: textOf(context.userMessage), contextId, taskId, ...(hitl ? { hitl } : {}) });

    if (context.task) {
      // A follow-up message on a task that was waiting: the agent carries on and completes.
      bus.publish(AgentEvent.task({ ...context.task, status: status(TaskState.TASK_STATE_WORKING) }));
      await sleep(this.workMs);
      bus.publish(
        AgentEvent.statusUpdate({ taskId, contextId, status: status(TaskState.TASK_STATE_COMPLETED, agentMessage(taskId, contextId, this.reply)), metadata: undefined }),
      );
      bus.finished();
      return;
    }

    if (this.behavior === "already-complete") {
      bus.publish(AgentEvent.task(task(taskId, contextId, status(TaskState.TASK_STATE_COMPLETED, agentMessage(taskId, contextId, this.reply)))));
      bus.finished();
      return;
    }

    bus.publish(AgentEvent.task(task(taskId, contextId, status(TaskState.TASK_STATE_SUBMITTED))));
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: status(TaskState.TASK_STATE_WORKING), metadata: undefined }));

    for (const step of this.steps) {
      bus.publish(
        AgentEvent.statusUpdate({ taskId, contextId, status: status(TaskState.TASK_STATE_WORKING, stepMessage(taskId, contextId, step)), metadata: undefined }),
      );
    }

    if (this.behavior === "input-required" || this.behavior === "auth-required") {
      const state = this.behavior === "input-required" ? TaskState.TASK_STATE_INPUT_REQUIRED : TaskState.TASK_STATE_AUTH_REQUIRED;
      bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: status(state, agentMessage(taskId, contextId, this.question)), metadata: undefined }));
      bus.finished();
      return;
    }

    if (this.behavior === "tool-approval" || this.behavior === "ask-user" || this.behavior === "sign-in") {
      const request = this.hitlRequest(this.behavior);
      const asking = agentMessage(taskId, contextId, this.question);
      // Without the extension active the agent can only ask in prose, which a person can answer only in kind.
      if (context.context.requestedExtensions?.some((uri) => uri.includes(HITL_EXTENSION_URI))) {
        asking.metadata = { [HITL_EXTENSION_URI]: request };
        asking.extensions = [HITL_EXTENSION_URI];
      }
      const state = this.behavior === "sign-in" ? TaskState.TASK_STATE_AUTH_REQUIRED : TaskState.TASK_STATE_INPUT_REQUIRED;
      bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: status(state, asking), metadata: undefined }));
      bus.finished();
      return;
    }

    const canceled = new Promise<"canceled">((resolve) => this.cancelSignals.set(taskId, () => resolve("canceled")));
    const worked = this.behavior === "run-forever" ? new Promise<never>(() => {}) : sleep(this.workMs);
    if ((await Promise.race([worked, canceled])) === "canceled") return;

    const final = { fail: TaskState.TASK_STATE_FAILED, reject: TaskState.TASK_STATE_REJECTED }[this.behavior as string] ?? TaskState.TASK_STATE_COMPLETED;
    bus.publish(
      AgentEvent.statusUpdate({ taskId, contextId, status: status(final, agentMessage(taskId, contextId, this.reply)), metadata: undefined }),
    );
    bus.finished();
  }
}

function status(state: TaskState, message?: Message): Task["status"] {
  return { state, message, timestamp: new Date().toISOString() };
}

function task(id: string, contextId: string, taskStatus: Task["status"]): Task {
  return { id, contextId, status: taskStatus, artifacts: [], history: [], metadata: undefined };
}

function agentMessage(taskId: string, contextId: string, text: string): Message {
  return {
    messageId: randomUUID(),
    contextId,
    taskId,
    role: Role.ROLE_AGENT,
    parts: [{ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "text/plain" }],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
}

function stepMessage(taskId: string, contextId: string, step: FakeStep): Message {
  const message = agentMessage(taskId, contextId, "");
  const part = (content: Message["parts"][number]["content"], metadata?: Record<string, unknown>): Message["parts"][number] => ({
    content,
    metadata,
    filename: "",
    mediaType: content?.$case === "data" ? "application/json" : "text/plain",
  });
  if ("text" in step) message.parts = [part({ $case: "text", value: step.text })];
  else if ("thought" in step) message.parts = [part({ $case: "text", value: step.thought }, { kagent_thought: true })];
  else if ("toolCall" in step) message.parts = [part({ $case: "data", value: step.toolCall }, { kagent_type: "function_call" })];
  else message.parts = [part({ $case: "data", value: step.toolResult }, { kagent_type: "function_response" })];
  return message;
}

function textOf(message: Message): string {
  return message.parts.map((part) => (part.content?.$case === "text" ? part.content.value : "")).join("");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
