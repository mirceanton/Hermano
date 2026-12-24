import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { oauthProviderFor } from "../a2a/oauth.js";
import type { McpServerAuth, McpServerConfig } from "../profiles/config.js";

/** Bounds telling a server that its session is over, which nothing waits for. */
const TERMINATE_TIMEOUT_MS = 2_000;
/** Longest error text passed on: a server may answer with a whole page. */
const MAX_ERROR_LENGTH = 300;

/** A failure to talk to an MCP server. The message is safe to show: it never contains credentials. */
export class McpServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpServerError";
  }
}

export interface McpClientOptions {
  /** Bounds the whole operation, including fetching an access token. */
  timeoutMs: number;
  /** Removes configured secrets from an error message (ProfilesConfig.redact). */
  redact: (text: string) => string;
}

/** Connects to an MCP server, lists its tools and disconnects. Throws an McpServerError if any of that fails. */
export async function listMcpTools(server: McpServerConfig, { timeoutMs, redact }: McpClientOptions): Promise<Tool[]> {
  const sentTokens = new Set<string>();
  const client = new Client({ name: "hermano", version: "1.0.0" });
  // Credentials can't leave the server's origin: the SDK refuses to follow any redirect that does. One within it is fine (e.g. to a trailing slash).
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    ...(server.auth.type === "bearer" && { requestInit: { headers: { Authorization: `Bearer ${server.auth.token}` } } }),
    ...(server.auth.type === "headers" && { requestInit: { headers: server.auth.headers } }),
    ...(server.auth.type === "oauth" && { fetch: oauthFetch(server.auth, sentTokens) }),
  });

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new McpServerError(`the server did not answer within ${timeoutMs / 1000}s`)), timeoutMs);
  });
  try {
    return await Promise.race([connectAndList(client, transport), deadline]);
  } catch (err) {
    let message = redact(describeError(err));
    for (const token of sentTokens) message = message.replaceAll(token, "[redacted]");
    throw new McpServerError(message.slice(0, MAX_ERROR_LENGTH));
  } finally {
    clearTimeout(timer);
    void disconnect(client, transport);
  }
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

/** Ends the session, so servers don't pile up abandoned ones, and closes the connection. */
async function disconnect(client: Client, transport: StreamableHTTPClientTransport): Promise<void> {
  const timer = setTimeout(() => void client.close(), TERMINATE_TIMEOUT_MS);
  await transport.terminateSession().catch(() => {});
  clearTimeout(timer);
  await client.close().catch(() => {});
}

/** A `fetch` that sends an OAuth access token, and retries once with a fresh one when the server answers 401. */
function oauthFetch(auth: Extract<McpServerAuth, { type: "oauth" }>, sentTokens: Set<string>): (url: string | URL, init?: RequestInit) => Promise<Response> {
  const provider = oauthProviderFor(auth.credentials);
  const send = async (url: string | URL, init?: RequestInit) => {
    const token = await provider.getToken();
    sentTokens.add(token);
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return { token, response: await fetch(url, { ...init, headers }) };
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
