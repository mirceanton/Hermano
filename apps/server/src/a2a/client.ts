import { randomUUID } from "node:crypto";
import { ClientFactory, ClientFactoryOptions, DefaultAgentCardResolver, JsonRpcTransportFactory, type Client } from "@a2a-js/sdk/client";
import { Role, TaskState, type Message, type Part, type Task } from "@a2a-js/sdk";

/** Bounds fetching the agent card, a one-off request made before anything is sent. */
const AGENT_CARD_TIMEOUT_MS = 10_000;
/** Bounds each GetTask / CancelTask call. */
const REQUEST_TIMEOUT_MS = 10_000;

/** The A2A task states Hermano distinguishes; anything the SDK reports that isn't one of these is "unknown". */
export type A2aTaskState =
  | "submitted"
  | "working"
  | "input_required"
  | "auth_required"
  | "completed"
  | "failed"
  | "canceled"
  | "rejected"
  | "unknown";

const TERMINAL_STATES: ReadonlySet<A2aTaskState> = new Set(["completed", "failed", "canceled", "rejected"]);

export function isTerminalState(state: A2aTaskState): boolean {
  return TERMINAL_STATES.has(state);
}

/** What Hermano needs to know about an A2A task, independent of the SDK's wire types. */
export interface A2aTaskSnapshot {
  /** Empty when the agent answered with a plain message instead of creating a task. */
  taskId: string;
  state: A2aTaskState;
  /** The agent's most recent message text, or "" if it hasn't said anything. */
  lastMessage: string;
}

/** Thrown when the agent didn't answer a send within the accept timeout. */
export class A2aSendTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(
      `agent did not return a task within ${Math.round(timeoutMs / 1000)}s; it probably does not support non-blocking send (returnImmediately)`,
    );
    this.name = "A2aSendTimeoutError";
  }
}

export interface A2aClientConfig {
  /** URL of the agent card (e.g. ".../.well-known/agent-card.json"). Empty means not configured. */
  agentCardUrl: string;
  /** Sent as a bearer token on every request to the agent. */
  token?: string | undefined;
}

/** The subset of A2aClient the delegation logic depends on — lets tests substitute a fake. */
export interface A2aClientLike {
  enabled(): boolean;
  sendMessage(text: string, acceptTimeoutMs: number): Promise<A2aTaskSnapshot>;
  getTask(taskId: string): Promise<A2aTaskSnapshot>;
  cancelTask(taskId: string): Promise<void>;
}

/**
 * A2A 1.0 JSON-RPC client for one agent. Wraps the official SDK, which
 * resolves the agent card, negotiates the protocol version and sends the
 * `A2A-Version` header on every call. The SDK client is built lazily on
 * first use so that merely constructing this (e.g. to cancel) costs nothing.
 */
export class A2aClient implements A2aClientLike {
  private readonly agentCardUrl: string;
  private readonly token: string | undefined;
  private sdkClient: Promise<Client> | undefined;

  constructor(config: A2aClientConfig) {
    this.agentCardUrl = config.agentCardUrl;
    this.token = config.token;
  }

  enabled(): boolean {
    return this.agentCardUrl !== "";
  }

  /** The SDK's `fetch` with the agent's bearer token (if any) added to every request. */
  private authenticatedFetch(): typeof fetch {
    const token = this.token;
    return async (input, init) => {
      const headers = new Headers(init?.headers);
      if (token) headers.set("Authorization", `Bearer ${token}`);
      return fetch(input, { ...init, headers });
    };
  }

  private client(): Promise<Client> {
    this.sdkClient ??= this.createClient();
    // A failed attempt (agent card unreachable) must not poison later calls.
    this.sdkClient.catch(() => {
      this.sdkClient = undefined;
    });
    return this.sdkClient;
  }

  private createClient(): Promise<Client> {
    const fetchImpl = this.authenticatedFetch();
    const factory = new ClientFactory(
      ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
        transports: [new JsonRpcTransportFactory({ fetchImpl })],
        preferredTransports: ["JSONRPC"],
        cardResolver: new DefaultAgentCardResolver({
          fetchImpl: (input, init) => fetchImpl(input, { ...init, signal: AbortSignal.timeout(AGENT_CARD_TIMEOUT_MS) }),
        }),
      }),
    );
    // The configured URL is the card itself, so no well-known path is appended.
    return factory.createFromUrl(this.agentCardUrl, "");
  }

  /**
   * Sends text as a new message in a fresh A2A context, asking the agent to
   * return as soon as it has created a task rather than wait for the work.
   * An agent that ignores that and blocks past acceptTimeoutMs yields
   * A2aSendTimeoutError.
   */
  async sendMessage(text: string, acceptTimeoutMs: number): Promise<A2aTaskSnapshot> {
    const client = await this.client();
    const signal = AbortSignal.timeout(acceptTimeoutMs);
    try {
      const result = await client.sendMessage(
        {
          tenant: "",
          message: {
            messageId: randomUUID(),
            contextId: randomUUID(),
            taskId: "",
            role: Role.ROLE_USER,
            parts: [{ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "text/plain" }],
            metadata: undefined,
            extensions: [],
            referenceTaskIds: [],
          },
          configuration: { acceptedOutputModes: [], taskPushNotificationConfig: undefined, returnImmediately: true },
          metadata: undefined,
        },
        { signal },
      );
      return "messageId" in result ? snapshotOfMessage(result) : snapshotOfTask(result);
    } catch (err) {
      if (signal.aborted) throw new A2aSendTimeoutError(acceptTimeoutMs);
      throw err;
    }
  }

  async getTask(taskId: string): Promise<A2aTaskSnapshot> {
    const client = await this.client();
    const task = await client.getTask({ tenant: "", id: taskId }, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    return snapshotOfTask(task);
  }

  /** Asks the agent to stop the task. Rejects if the agent refuses (e.g. not cancelable); callers treat that as best-effort. */
  async cancelTask(taskId: string): Promise<void> {
    const client = await this.client();
    await client.cancelTask({ tenant: "", id: taskId, metadata: undefined }, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  }
}

const STATE_NAMES: Partial<Record<TaskState, A2aTaskState>> = {
  [TaskState.TASK_STATE_SUBMITTED]: "submitted",
  [TaskState.TASK_STATE_WORKING]: "working",
  [TaskState.TASK_STATE_INPUT_REQUIRED]: "input_required",
  [TaskState.TASK_STATE_AUTH_REQUIRED]: "auth_required",
  [TaskState.TASK_STATE_COMPLETED]: "completed",
  [TaskState.TASK_STATE_FAILED]: "failed",
  [TaskState.TASK_STATE_CANCELED]: "canceled",
  [TaskState.TASK_STATE_REJECTED]: "rejected",
};

function snapshotOfTask(task: Task): A2aTaskSnapshot {
  const last = task.status?.message ?? [...task.history].reverse().find((m) => m.role === Role.ROLE_AGENT);
  return {
    taskId: task.id,
    state: STATE_NAMES[task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED] ?? "unknown",
    lastMessage: last ? textOf(last) : "",
  };
}

/** An agent that answers with a message alone has nothing left to track: it's an already-finished, task-less reply. */
function snapshotOfMessage(message: Message): A2aTaskSnapshot {
  return { taskId: "", state: "completed", lastMessage: textOf(message) };
}

function textOf(message: Message): string {
  return message.parts
    .map((part: Part) => (part.content?.$case === "text" ? part.content.value : ""))
    .filter((text) => text !== "")
    .join("\n")
    .trim();
}
