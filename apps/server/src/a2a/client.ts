import { randomUUID } from "node:crypto";
import { ClientFactory, ClientFactoryOptions, DefaultAgentCardResolver, JsonRpcTransportFactory, type Client } from "@a2a-js/sdk/client";
import { Role, TaskState, type Message, type Part, type Task } from "@a2a-js/sdk";
import type { ConversationPart } from "@hermano/shared";
import { oauthProviderFor, type OAuthClientCredentials, type OAuthTokenProvider } from "./oauth.js";
import { HITL_EXTENSION_HEADER, HITL_EXTENSION_URI, readHitlRequest, type HitlResponse } from "./hitl.js";

/** Bounds fetching the agent card, a one-off request made before anything is sent. */
const AGENT_CARD_TIMEOUT_MS = 10_000;
/** Bounds each GetTask / CancelTask call. */
const REQUEST_TIMEOUT_MS = 10_000;
/** How many redirects one request follows before giving up. */
const MAX_REDIRECTS = 5;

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

/** One message of an A2A conversation, reduced to what the chat view shows. */
export interface A2aHistoryMessage {
  /** The A2A message ID, unique within the conversation. */
  messageId: string;
  role: "user" | "agent";
  parts: ConversationPart[];
}

/** What Hermano needs to know about an A2A task, independent of the SDK's wire types. */
export interface A2aTaskSnapshot {
  /** Empty when the agent answered with a plain message instead of creating a task. */
  taskId: string;
  state: A2aTaskState;
  /** The ID of the agent's status message, which for an interrupted task is its question; lets a question already answered be told from a new one. */
  statusMessageId?: string | undefined;
  /** The agent's most recent message text, or "" if it hasn't said anything. */
  lastMessage: string;
  /** The conversation so far, oldest first: what Hermano sent and everything the agent said, including the status message. */
  history: A2aHistoryMessage[];
}

/** Thrown when the agent didn't answer a send within the accept timeout. */
export class A2aSendTimeoutError extends Error {
  constructor(
    public readonly timeoutMs: number,
    /** A reply continues an existing task, so the agent evidently handled a non-blocking send before: what's wrong with it is something else. */
    public readonly isReply = false,
  ) {
    super(
      isReply
        ? `agent did not acknowledge the reply within ${Math.round(timeoutMs / 1000)}s`
        : `agent did not return a task within ${Math.round(timeoutMs / 1000)}s; it probably does not support non-blocking send (returnImmediately)`,
    );
    this.name = "A2aSendTimeoutError";
  }
}

export interface A2aClientConfig {
  /** URL of the agent card (e.g. ".../.well-known/agent-card.json"). */
  agentCardUrl: string;
  /** Fixed headers (e.g. `Authorization`) sent on every request to the agent. */
  headers?: Record<string, string> | undefined;
  /** OAuth2 client credentials: a bearer access token is fetched from the token endpoint and sent on every request (and refreshed once on a 401). */
  oauth?: OAuthClientCredentials | undefined;
}

/** The subset of A2aClient the delegation logic depends on — lets tests substitute a fake. */
export interface A2aClientLike {
  sendMessage(text: string, acceptTimeoutMs: number): Promise<A2aTaskSnapshot>;
  getTask(taskId: string): Promise<A2aTaskSnapshot>;
  /**
   * Sends a follow-up message, with the given ID, on an existing task (same task and context), e.g. a human's answer to a question.
   * A structured human-in-the-loop response travels as the extension's payload; its text is the message's prose.
   */
  replyToTask(taskId: string, messageId: string, text: string, acceptTimeoutMs: number, hitl?: HitlResponse["payload"]): Promise<A2aTaskSnapshot>;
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
  private readonly headers: Record<string, string>;
  private readonly oauth: OAuthTokenProvider | undefined;
  private sdkClient: Promise<Client> | undefined;
  /** Whether the agent's card advertises Kagent's human-in-the-loop extension, which is then activated on every call. Known once the card is resolved. */
  private hitlEnabled = false;

  constructor(config: A2aClientConfig) {
    this.agentCardUrl = config.agentCardUrl;
    this.headers = config.headers ?? {};
    this.oauth = config.oauth ? oauthProviderFor(config.oauth) : undefined;
  }

  /**
   * The SDK's `fetch` with the agent's fixed headers (credentials) added only to requests
   * for the agent card's own origin: the card may advertise an interface on another origin,
   * which must not receive them. Redirects are followed by hand so each hop is judged the same way.
   */
  private authenticatedFetch(): typeof fetch {
    const fixedHeaders = this.headers;
    const cardOrigin = new URL(this.agentCardUrl).origin;
    const oauth = this.oauth;
    return async (input, init) => {
      let url = input instanceof Request ? input.url : String(input);
      let method = init?.method ?? (input instanceof Request ? input.method : "GET");
      let body = init?.body ?? (input instanceof Request ? input.body : undefined);
      const base = new Headers(input instanceof Request ? input.headers : undefined);
      new Headers(init?.headers).forEach((value, name) => base.set(name, value));
      // The extension has to be active on the call that makes the agent ask: a request made without it is only prose, which can't be answered in kind.
      if (this.hitlEnabled) base.set(HITL_EXTENSION_HEADER, HITL_EXTENSION_URI);

      // A rejected token is retried once with a fresh one, which needs the body to be sendable twice.
      if (oauth && body != null && typeof body !== "string") body = await new Response(body).arrayBuffer();
      let refreshed = false;

      for (let hop = 0; ; hop++) {
        const headers = new Headers(base);
        let sentToken: string | undefined;
        if (new URL(url).origin === cardOrigin) {
          for (const [name, value] of Object.entries(fixedHeaders)) headers.set(name, value);
          if (oauth) {
            sentToken = await oauth.getToken();
            headers.set("Authorization", `Bearer ${sentToken}`);
          }
        }
        const response = await fetch(url, { ...init, method, body, headers, redirect: "manual", ...(body ? { duplex: "half" } : {}) } as RequestInit);
        if (response.status === 401 && oauth && sentToken !== undefined && !refreshed) {
          refreshed = true;
          oauth.invalidate(sentToken);
          await response.body?.cancel();
          hop--;
          continue;
        }
        const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
        if (!location) return response;
        if (hop >= MAX_REDIRECTS) throw new Error(`too many redirects fetching ${url}`);
        await response.body?.cancel();
        url = new URL(location, url).href;
        // As fetch itself does: 303, and 301/302 after a POST, continue as a body-less GET.
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          base.delete("content-type");
        }
      }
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

  private async createClient(): Promise<Client> {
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
    const client = await factory.createFromUrl(this.agentCardUrl, "");
    const card = await client.getAgentCard({ signal: AbortSignal.timeout(AGENT_CARD_TIMEOUT_MS) });
    this.hitlEnabled = card.capabilities?.extensions.some((extension) => extension.uri === HITL_EXTENSION_URI) ?? false;
    return client;
  }

  /**
   * Sends text as a new message in a fresh A2A context, asking the agent to
   * return as soon as it has created a task rather than wait for the work.
   * An agent that ignores that and blocks past acceptTimeoutMs yields
   * A2aSendTimeoutError.
   */
  async sendMessage(text: string, acceptTimeoutMs: number): Promise<A2aTaskSnapshot> {
    return this.send(userMessage(randomUUID(), randomUUID(), "", text), acceptTimeoutMs);
  }

  /**
   * Sends text as a follow-up on an existing task, in the task's own context
   * (read from the agent first, so the reply continues the same task rather
   * than starting another).
   */
  async replyToTask(taskId: string, messageId: string, text: string, acceptTimeoutMs: number, hitl?: HitlResponse["payload"]): Promise<A2aTaskSnapshot> {
    const client = await this.client();
    const task = await client.getTask({ tenant: "", id: taskId }, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    return this.send(userMessage(messageId, task.contextId, taskId, text, hitl), acceptTimeoutMs, true);
  }

  private async send(sent: Message, acceptTimeoutMs: number, isReply = false): Promise<A2aTaskSnapshot> {
    const client = await this.client();
    const signal = AbortSignal.timeout(acceptTimeoutMs);
    try {
      const result = await client.sendMessage(
        {
          tenant: "",
          message: sent,
          configuration: { acceptedOutputModes: [], taskPushNotificationConfig: undefined, returnImmediately: true },
          metadata: undefined,
        },
        { signal },
      );
      const snapshot = "messageId" in result ? snapshotOfMessage(result) : snapshotOfTask(result);
      // The agent may not echo the message back yet; Hermano's own copy of it always leads the conversation.
      return { ...snapshot, history: [historyMessageOf(sent), ...snapshot.history.filter((m) => m.messageId !== sent.messageId)] };
    } catch (err) {
      if (signal.aborted) throw new A2aSendTimeoutError(acceptTimeoutMs, isReply);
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

/** A user message; a structured human-in-the-loop response must both sit in the message's metadata and declare the extension, or the agent reads it as plain text. */
function userMessage(messageId: string, contextId: string, taskId: string, text: string, hitl?: HitlResponse["payload"]): Message {
  return {
    messageId,
    contextId,
    taskId,
    role: Role.ROLE_USER,
    parts: [{ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "text/plain" }],
    metadata: hitl ? { [HITL_EXTENSION_URI]: hitl } : undefined,
    extensions: hitl ? [HITL_EXTENSION_URI] : [],
    referenceTaskIds: [],
  };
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
  // The status message is the agent's latest word and may not be in the history yet.
  const messages = task.status?.message && !task.history.some((m) => m.messageId === task.status?.message?.messageId) ? [...task.history, task.status.message] : task.history;
  return {
    taskId: task.id,
    state: STATE_NAMES[task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED] ?? "unknown",
    statusMessageId: task.status?.message?.messageId,
    lastMessage: last ? textOf(last) : "",
    history: messages.map(historyMessageOf),
  };
}

/** An agent that answers with a message alone has nothing left to track: it's an already-finished, task-less reply. */
function snapshotOfMessage(message: Message): A2aTaskSnapshot {
  return { taskId: "", state: "completed", lastMessage: textOf(message), history: [historyMessageOf(message)] };
}

function historyMessageOf(message: Message): A2aHistoryMessage {
  const request = readHitlRequest(message.metadata, message.extensions);
  return {
    messageId: message.messageId,
    role: message.role === Role.ROLE_USER ? "user" : "agent",
    parts: [...message.parts.flatMap(conversationPartOf), ...(request ? [request] : [])],
  };
}

/**
 * Agent runtimes mark structured parts in the part's metadata under a
 * runtime prefix (`kagent_type`, `adk_type`): function calls and responses
 * travel as data parts, reasoning as text parts flagged as thought.
 */
function metadataValue(part: Part, name: string): unknown {
  return part.metadata?.[`kagent_${name}`] ?? part.metadata?.[`adk_${name}`];
}

function conversationPartOf(part: Part): ConversationPart[] {
  const content = part.content;
  if (content?.$case === "text") {
    if (content.value === "") return [];
    return [{ type: metadataValue(part, "thought") === true ? "reasoning" : "text", text: content.value }];
  }
  if (content?.$case === "data") {
    const data = (content.value ?? {}) as { id?: unknown; name?: unknown; args?: unknown; response?: unknown };
    const id = typeof data.id === "string" ? data.id : "";
    const name = typeof data.name === "string" ? data.name : "";
    switch (metadataValue(part, "type")) {
      case "function_call":
        return [{ type: "tool_call", id, name, args: data.args ?? null }];
      case "function_response":
        return [{ type: "tool_result", id, name, result: data.response ?? null }];
      default:
        return [{ type: "text", text: JSON.stringify(content.value, null, 2) }];
    }
  }
  if (content?.$case === "url") return [{ type: "text", text: content.value }];
  if (content?.$case === "raw") return [{ type: "text", text: `[file${part.filename ? `: ${part.filename}` : ""}]` }];
  return [];
}

function textOf(message: Message): string {
  return message.parts
    .map((part: Part) => (part.content?.$case === "text" ? part.content.value : ""))
    .filter((text) => text !== "")
    .join("\n")
    .trim();
}
