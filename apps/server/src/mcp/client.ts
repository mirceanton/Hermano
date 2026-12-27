import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ErrorCode, ListToolsResultSchema, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { oauthProviderFor } from "./oauth.js";
import { patientFetch } from "../lib/patient-fetch.js";
import type { OmittedTool } from "@hermano/shared";
import { mayBeCredential, type McpServerAuth, type McpServerConfig } from "../profiles/config.js";
import { redactTool } from "./redact-tool.js";

/** Bounds telling a server that its session is over, which nothing waits for. */
const TERMINATE_TIMEOUT_MS = 2_000;
/** Longest error text passed on: a server may answer with a whole page. */
const MAX_ERROR_LENGTH = 300;
/** Longer for a tool call, whose errors tell the model what to change. */
const MAX_TOOL_ERROR_LENGTH = 2_000;
/** Bounds one tool call. */
const TOOL_CALL_TIMEOUT_MS = 5 * 60_000;
/** How long after the end of a response its result, if it had one, has been handled for sure. */
const RESPONSE_ENDED_GRACE_MS = 1_000;
const MAY_HAVE_TAKEN_EFFECT = "; the call may still have taken effect";

/** A failure to talk to an MCP server. The message is safe to show: it never contains credentials. */
export class McpServerError extends Error {
  /** Whether it is certain that the server never got the tool call, so that making it again can't repeat anything. */
  readonly notSent: boolean;
  /** Whether the session can't be relied on anymore: calls should be made in a new one. */
  readonly connectionLost: boolean;

  constructor(message: string, { notSent = false, connectionLost = false } = {}) {
    super(message);
    this.notSent = notSent;
    this.connectionLost = connectionLost;
    this.name = "McpServerError";
  }
}

export interface McpClientOptions {
  /** Bounds connecting and listing the tools, including fetching an access token. */
  timeoutMs: number;
  /** Removes configured secrets from any text the server sends (ProfilesConfig.redact). */
  redact: (text: string) => string;
  /** The same for the names of tools and parameters (ProfilesConfig.redactName). */
  redactName: (text: string) => string;
  /** Gives up connecting; its reason is thrown. It has no effect once connected. */
  signal?: AbortSignal;
}

type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** A session with an MCP server. Everything it returns or throws has been stripped of credentials. */
export interface McpConnection {
  /** The tools the server offered when the session started, apart from the omitted ones. */
  tools: Tool[];
  /** Tools that can't be used because a name contains a credential. */
  omittedTools: OmittedTool[];
  /**
   * Calls a tool and returns its result as text. A failure, whether reported by the tool or in
   * reaching it, is thrown as an McpServerError; when `signal` aborts, its reason is thrown and the server is told to stop.
   */
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
  /**
   * The same for a tool that only reads, whose result is needed as the server sent it. Unlike everything
   * else, the content has NOT been stripped of credentials: it must not be stored or shown unless clean() leaves it as it is.
   */
  readContent(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult["content"]>;
  /** Removes configured secrets, and the access tokens this session has used, from a text. */
  clean(text: string): string;
  /** Ends the session, along with any call in progress. Never throws. */
  close(): Promise<void>;
}

/** Connects to an MCP server, lists its tools and disconnects. Throws an McpServerError if any of that fails. */
export async function listMcpTools(server: McpServerConfig, options: McpClientOptions): Promise<Pick<McpConnection, "tools" | "omittedTools">> {
  const connection = await connectMcpServer(server, options);
  void connection.close();
  return { tools: connection.tools, omittedTools: connection.omittedTools };
}

/** Starts a session with an MCP server and lists its tools. Throws an McpServerError if that fails. */
export async function connectMcpServer(server: McpServerConfig, { timeoutMs, redact, redactName, signal: connectSignal }: McpClientOptions): Promise<McpConnection> {
  connectSignal?.throwIfAborted();
  const sentTokens = new Set<string>();
  const client = new Client({ name: "hermano", version: "1.0.0" });
  // Credentials can't leave the server's origin: the SDK refuses to follow any redirect that does. One within it is fine (e.g. to a trailing slash).
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    ...(server.auth.type === "bearer" && { requestInit: { headers: { Authorization: `Bearer ${server.auth.token}` } } }),
    ...(server.auth.type === "headers" && { requestInit: { headers: server.auth.headers } }),
    fetch: cancellableFetch(server.auth.type === "oauth" ? oauthFetch(server.auth, sentTokens) : trackedFetch),
  });
  const withoutTokens = (text: string, tokens: string[]) => tokens.reduce((result, token) => result.replaceAll(token, "[redacted]"), text);
  const clean = (text: string) => withoutTokens(redact(text), [...sentTokens]);
  const cleanName = (name: string) => withoutTokens(redactName(name), [...sentTokens].filter((token) => mayBeCredential(token)));
  const toError = (err: unknown, maxLength: number) => new McpServerError(clean(describeError(err)).slice(0, maxLength));
  const toCallError = (err: unknown, { mayHaveArrived }: CallInProgress, doubt: string) => {
    const { message } = toError(err, MAX_TOOL_ERROR_LENGTH);
    // An answer of the server to the call itself. Anything else went wrong underneath.
    if (err instanceof McpError) return new McpServerError(message);
    if (!mayHaveArrived) return new McpServerError(message, { notSent: true, connectionLost: true });
    const status = err instanceof StreamableHTTPError ? (err.code ?? 0) : 0;
    // A proxy may answer with 408 or 499 after it has passed the call on.
    const refused = status >= 400 && status < 500 && status !== 408 && status !== 499;
    // What servers answer when they don't know the session, e.g. because they were restarted.
    const hint = status === 400 || status === 404 ? ". It refused the call, possibly because it no longer knows the session; the next call uses a new one" : "";
    return new McpServerError(refused ? `${message}${hint}` : `${message}${doubt}`, { connectionLost: true });
  };

  let timer: NodeJS.Timeout | undefined;
  let abandon = () => {};
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new McpServerError(`the server did not answer within ${timeoutMs / 1000}s`)), timeoutMs);
    connectSignal?.addEventListener("abort", abandon = () => reject(connectSignal.reason));
  });
  const tools: Tool[] = [];
  const omittedTools: OmittedTool[] = [];
  try {
    for (const tool of await Promise.race([connectAndList(client, transport), deadline])) {
      const result = redactTool(tool, { text: clean, name: cleanName });
      if ("tool" in result) tools.push(result.tool);
      else omittedTools.push(result.omitted);
    }
  } catch (err) {
    void disconnect(client, transport);
    connectSignal?.throwIfAborted();
    throw toError(err, MAX_ERROR_LENGTH);
  } finally {
    clearTimeout(timer);
    connectSignal?.removeEventListener("abort", abandon);
  }
  for (const omitted of omittedTools) warnAboutOmitted(server.name, omitted);
  // The SDK only says like this that it has given up on resuming a response.
  client.onerror = (err) => {
    if (err.message.startsWith("Maximum reconnection attempts")) callInProgress.getStore()?.onResponseEnded();
  };

  /** Makes a call. `doubt` is added to an error that leaves open whether the server has handled it. */
  const call = async (name: string, args: Record<string, unknown>, signal: AbortSignal, doubt: string): Promise<CallToolResult> => {
    signal.throwIfAborted();
    // Also aborted once the call has ended some other way, e.g. timed out: it must not reach the server after that either.
    const ended = new AbortController();
    const callSignal = AbortSignal.any([signal, ended.signal]);
    // The SDK gets a signal of its own, detached once the call has ended: it never stops listening, and would report finished calls as cancelled too.
    const cancelled = new AbortController();
    const cancel = () => cancelled.abort(signal.reason);
    signal.addEventListener("abort", cancel);
    let endedTimer: NodeJS.Timeout | undefined;
    let onResponseEnded = () => {};
    const responseEnded = new Promise<never>((_resolve, reject) => {
      onResponseEnded = () => {
        endedTimer ??= setTimeout(() => reject(new Error("the connection was closed before the result arrived")), RESPONSE_ENDED_GRACE_MS);
      };
    });
    const progress: CallInProgress = { signal: callSignal, mayHaveArrived: false, onResponseEnded };
    let result: CallToolResult;
    try {
      // Not client.callTool(), for the same reason as in connectAndList().
      const request = callInProgress.run(progress, () =>
        client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, { signal: cancelled.signal, timeout: TOOL_CALL_TIMEOUT_MS }),
      );
      result = await Promise.race([request, responseEnded]);
    } catch (err) {
      signal.throwIfAborted();
      if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) {
        throw new McpServerError(`no result within ${TOOL_CALL_TIMEOUT_MS / 60_000} minutes${doubt}`, { connectionLost: true });
      }
      throw toCallError(err, progress, doubt);
    } finally {
      progress.onResponseEnded = () => {};
      clearTimeout(endedTimer);
      signal.removeEventListener("abort", cancel);
      ended.abort();
    }
    if (result.isError) throw new McpServerError(clean(resultText(result)) || "the tool failed without saying why");
    return result;
  };

  return {
    tools,
    omittedTools,
    callTool: async (name, args, signal) => clean(resultText(await call(name, args, signal, MAY_HAVE_TAKEN_EFFECT))),
    readContent: async (name, args, signal) => (await call(name, args, signal, "")).content,
    clean,
    close: () => disconnect(client, transport),
  };
}

interface CallInProgress {
  /** Aborted when the call is given up on. The SDK stops waiting then but doesn't abort sending the request, so `fetch` gets the signal this way. */
  signal: AbortSignal;
  /** Whether the server may have got the call. Once true, making it again could repeat what it does. */
  mayHaveArrived: boolean;
  /** Called when the connection for the response has ended for good, with or without a result. The SDK would go on waiting for one. */
  onResponseEnded: () => void;
}

/** The tool call being made, for the `fetch` that the SDK makes for it. */
const callInProgress = new AsyncLocalStorage<CallInProgress>();

/** A `fetch` that stops along with the tool call it is for. Telling the server that a call is cancelled still goes through. */
function cancellableFetch(send: Fetch): Fetch {
  return async (url, init) => {
    const call = callInProgress.getStore();
    if (!call || isCancellation(init?.body)) return send(url, init);
    const response = await send(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, call.signal]) : call.signal });
    // Other methods only resume an earlier response, and the SDK retries those.
    if (init?.method === "POST" && response.body && response.headers.get("content-type")?.startsWith("text/event-stream")) {
      Object.defineProperty(response, "body", { value: watchEnd(response.body, () => call.onResponseEnded()) });
    }
    return response;
  };
}

/** Passes an event stream on, and calls `onEnd` when it ends or breaks, unless it can be resumed: its events have IDs then. */
function watchEnd(stream: ReadableStream<Uint8Array>, onEnd: () => void): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let resumable = false;
  let line = "";
  const ended = () => {
    if (!resumable) onEnd();
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          ended();
          controller.close();
          return;
        }
        if (!resumable) {
          line += decoder.decode(value, { stream: true });
          resumable = /(^|[\r\n])id:/.test(line);
          // Only the start of the last line can still turn out to be an ID.
          line = line.slice(Math.max(line.lastIndexOf("\n"), line.lastIndexOf("\r"), 0)).slice(0, 10);
        }
        controller.enqueue(value);
      } catch (err) {
        ended();
        controller.error(err);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** A `fetch` that records whether the tool call it is for may have reached the server. */
const trackedFetch: Fetch = async (url, init) => {
  const call = callInProgress.getStore();
  // A redirect or a rejected token may have come before this request.
  const before = call?.mayHaveArrived ?? false;
  // Not only once there is a response: the call can fail for another reason while this waits for one.
  if (call) call.mayHaveArrived = true;
  try {
    return await patientFetch(url, init);
  } catch (err) {
    if (call && failedToConnect(err)) call.mayHaveArrived = before;
    throw err;
  }
};

/** Whether a request failed before there was a connection to send it on. When in doubt, it didn't. */
function failedToConnect(err: unknown): boolean {
  const cause = err instanceof Error ? err.cause : undefined;
  // With several addresses for a name, all of them have to have failed.
  const failures: unknown[] = cause instanceof AggregateError ? cause.errors : [cause];
  return (
    failures.length > 0 &&
    failures.every((failure) => {
      const { syscall, code } = (failure ?? {}) as NodeJS.ErrnoException;
      return syscall === "connect" || syscall === "getaddrinfo" || code === "UND_ERR_CONNECT_TIMEOUT";
    })
  );
}

function isCancellation(body: RequestInit["body"]): boolean {
  return typeof body === "string" && (JSON.parse(body) as { method?: string }).method === "notifications/cancelled";
}

async function connectAndList(client: Client, transport: StreamableHTTPClientTransport): Promise<Tool[]> {
  await client.connect(transport);
  if (!client.getServerCapabilities()?.tools) return [];

  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    // Not client.listTools(): that also compiles every output schema, so a single invalid one would hide all tools.
    const page = await client.request({ method: "tools/list", params: { cursor } }, ListToolsResultSchema);
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

/** Warnings about tools that were given already. Servers are connected to again and again. */
const warned = new Set<string>();

function warnAboutOmitted(server: string, { name, reason }: OmittedTool): void {
  const where = reason === "name" ? "its name" : "the name of one of its parameters";
  const warning = `mcp: left out the tool "${name}" of MCP server "${server}", as ${where} contains a configured credential`;
  if (!warned.has(warning)) console.warn(warning);
  warned.add(warning);
}

/** A tool result as text. Content a model can't read as text is only named. */
function resultText({ content, structuredContent }: CallToolResult): string {
  if (content.length === 0) return structuredContent ? JSON.stringify(structuredContent) : "";
  return content
    .map((item) => {
      switch (item.type) {
        case "text":
          return item.text;
        case "resource":
          return "text" in item.resource ? item.resource.text : `[binary content omitted: ${item.resource.uri}]`;
        case "resource_link":
          return `[resource: ${item.uri}]`;
        default:
          return `[${item.type} omitted: ${item.mimeType}]`;
      }
    })
    .join("\n");
}

/** Ends the session, so servers don't pile up abandoned ones, and closes the connection. */
async function disconnect(client: Client, transport: StreamableHTTPClientTransport): Promise<void> {
  const timer = setTimeout(() => void client.close(), TERMINATE_TIMEOUT_MS);
  await transport.terminateSession().catch(() => {});
  clearTimeout(timer);
  await client.close().catch(() => {});
}

/** A `fetch` that sends an OAuth access token, and retries once with a fresh one when the server answers 401. Nothing is sent once its signal has aborted. */
function oauthFetch(auth: Extract<McpServerAuth, { type: "oauth" }>, sentTokens: Set<string>): Fetch {
  const provider = oauthProviderFor(auth.credentials);
  const send = async (url: string | URL, init?: RequestInit) => {
    const token = await provider.getToken();
    // Fetching the token can take a while, and isn't aborted itself as other calls may share it.
    init?.signal?.throwIfAborted();
    sentTokens.add(token);
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return { token, response: await trackedFetch(url, { ...init, headers }) };
  };
  return async (url, init) => {
    const { token, response } = await send(url, init);
    if (response.status !== 401) return response;
    await response.body?.cancel();
    provider.invalidate(token);
    return (await send(url, init)).response;
  };
}

function describeError(err: unknown): string {
  // The SDK appends the raw response body, which says little a status doesn't and may hold anything.
  if (err instanceof StreamableHTTPError && err.code !== undefined && err.code > 0) return `the server answered HTTP ${err.code}`;
  if (!(err instanceof Error)) return String(err);
  // Errors from parsing a response quote parts of it, possibly a fragment of a secret that redacting wouldn't recognise.
  if (err instanceof SyntaxError || "issues" in err) return "the server sent an invalid response";
  // fetch only says "fetch failed"; what went wrong is in its cause.
  const cause = err.cause as NodeJS.ErrnoException | undefined;
  const detail = cause?.message || cause?.code;
  return detail ? `${err.message}: ${detail}` : err.message;
}
