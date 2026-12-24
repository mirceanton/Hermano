import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ErrorCode, ListToolsResultSchema, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { oauthProviderFor } from "../a2a/oauth.js";
import { patientFetch } from "../lib/patient-fetch.js";
import type { McpServerAuth, McpServerConfig } from "../profiles/config.js";

/** Bounds telling a server that its session is over, which nothing waits for. */
const TERMINATE_TIMEOUT_MS = 2_000;
/** Longest error text passed on: a server may answer with a whole page. */
const MAX_ERROR_LENGTH = 300;
/** Longer for a tool call, whose errors tell the model what to change. */
const MAX_TOOL_ERROR_LENGTH = 2_000;
/** Bounds one tool call: when a server's connection drops before the result, the SDK would otherwise wait forever. */
const TOOL_CALL_TIMEOUT_MS = 5 * 60_000;

/** A failure to talk to an MCP server. The message is safe to show: it never contains credentials. */
export class McpServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpServerError";
  }
}

export interface McpClientOptions {
  /** Bounds connecting and listing the tools, including fetching an access token. */
  timeoutMs: number;
  /** Removes configured secrets from any text the server sends (ProfilesConfig.redact). */
  redact: (text: string) => string;
  /** Gives up connecting; its reason is thrown. It has no effect once connected. */
  signal?: AbortSignal;
}

type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** A session with an MCP server. Everything it returns or throws has been stripped of credentials. */
export interface McpConnection {
  /** The tools the server offered when the session started. */
  tools: Tool[];
  /**
   * Calls a tool and returns its result as text. A failure, whether reported by the tool or in
   * reaching it, is thrown as an McpServerError; when `signal` aborts, its reason is thrown and the server is told to stop.
   */
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
  /** Ends the session, along with any call in progress. Never throws. */
  close(): Promise<void>;
}

/** Connects to an MCP server, lists its tools and disconnects. Throws an McpServerError if any of that fails. */
export async function listMcpTools(server: McpServerConfig, options: McpClientOptions): Promise<Tool[]> {
  const connection = await connectMcpServer(server, options);
  void connection.close();
  return connection.tools;
}

/** Starts a session with an MCP server and lists its tools. Throws an McpServerError if that fails. */
export async function connectMcpServer(server: McpServerConfig, { timeoutMs, redact, signal: connectSignal }: McpClientOptions): Promise<McpConnection> {
  connectSignal?.throwIfAborted();
  const sentTokens = new Set<string>();
  const client = new Client({ name: "hermano", version: "1.0.0" });
  // Credentials can't leave the server's origin: the SDK refuses to follow any redirect that does. One within it is fine (e.g. to a trailing slash).
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    ...(server.auth.type === "bearer" && { requestInit: { headers: { Authorization: `Bearer ${server.auth.token}` } } }),
    ...(server.auth.type === "headers" && { requestInit: { headers: server.auth.headers } }),
    fetch: cancellableFetch(server.auth.type === "oauth" ? oauthFetch(server.auth, sentTokens) : patientFetch),
  });
  const clean = (text: string) => [...sentTokens].reduce((result, token) => result.replaceAll(token, "[redacted]"), redact(text));
  const toError = (err: unknown, maxLength: number) => new McpServerError(clean(describeError(err)).slice(0, maxLength));

  let timer: NodeJS.Timeout | undefined;
  let abandon = () => {};
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new McpServerError(`the server did not answer within ${timeoutMs / 1000}s`)), timeoutMs);
    connectSignal?.addEventListener("abort", abandon = () => reject(connectSignal.reason));
  });
  let tools: Tool[];
  try {
    tools = await Promise.race([connectAndList(client, transport), deadline]);
  } catch (err) {
    void disconnect(client, transport);
    connectSignal?.throwIfAborted();
    throw toError(err, MAX_ERROR_LENGTH);
  } finally {
    clearTimeout(timer);
    connectSignal?.removeEventListener("abort", abandon);
  }

  return {
    tools,
    async callTool(name, args, signal) {
      signal.throwIfAborted();
      // Also aborted once the call has ended some other way, e.g. timed out: it must not reach the server after that either.
      const ended = new AbortController();
      const callSignal = AbortSignal.any([signal, ended.signal]);
      // The SDK gets a signal of its own, detached once the call has ended: it never stops listening, and would report finished calls as cancelled too.
      const cancelled = new AbortController();
      const cancel = () => cancelled.abort(signal.reason);
      signal.addEventListener("abort", cancel);
      let result: CallToolResult;
      try {
        // Not client.callTool(), for the same reason as in connectAndList().
        result = await requestSignal.run(callSignal, () =>
          client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, { signal: cancelled.signal, timeout: TOOL_CALL_TIMEOUT_MS }),
        );
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) {
          throw new McpServerError(`no result within ${TOOL_CALL_TIMEOUT_MS / 60_000} minutes; the call may still have taken effect`);
        }
        throw toError(err, MAX_TOOL_ERROR_LENGTH);
      } finally {
        signal.removeEventListener("abort", cancel);
        ended.abort();
      }
      const text = clean(resultText(result));
      if (result.isError) throw new McpServerError(text || "the tool failed without saying why");
      return text;
    },
    close: () => disconnect(client, transport),
  };
}

/**
 * The signal of the tool call being made. The SDK stops waiting for a cancelled
 * request but doesn't abort sending it, so the signal is handed to `fetch` this way.
 */
const requestSignal = new AsyncLocalStorage<AbortSignal>();

/** A `fetch` that stops along with the tool call it is for. Telling the server that a call is cancelled still goes through. */
function cancellableFetch(send: Fetch): Fetch {
  return (url, init) => {
    const signal = requestSignal.getStore();
    if (!signal || isCancellation(init?.body)) return send(url, init);
    return send(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
  };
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
    return { token, response: await patientFetch(url, { ...init, headers }) };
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
