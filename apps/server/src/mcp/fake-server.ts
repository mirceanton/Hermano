import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Server as SdkServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";

export interface FakeMcpServerOptions {
  tools?: Tool[];
  /** How many tools one tools/list page holds; all of them by default. */
  pageSize?: number;
  /** Answers a tool call; an empty result by default. `signal` aborts when the client cancels the call. Throwing gives a protocol error. */
  onCall?: (name: string, args: Record<string, unknown>, signal: AbortSignal) => CallToolResult | Promise<CallToolResult>;
  /** Requests this rejects get a 401 with `rejection` as the body. */
  accept?: (headers: IncomingHttpHeaders) => boolean;
  rejection?: (headers: IncomingHttpHeaders) => string;
  /** Where to redirect (307) a request, if at all. */
  redirect?: (url: string, method: string) => string | undefined;
  /** The status to answer a request with instead of handling it, if any. */
  respond?: () => number | undefined;
  /** How long it takes to answer a request; as fast as possible by default. */
  latencyMs?: number;
  /** Accept connections but never answer. */
  hang?: boolean;
}

/** A Streamable HTTP MCP server with sessions that lists the given tools and records the requests and tool calls it got. */
export class FakeMcpServer {
  readonly requests: { method: string; headers: IncomingHttpHeaders }[] = [];
  /** The methods of the JSON-RPC messages it got, in order. */
  readonly messages: string[] = [];
  /** Requests the client gave up on before they were answered. */
  dropped = 0;
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];
  /** Sessions started and not terminated by the client since. */
  readonly sessions = new Map<string, StreamableHTTPServerTransport>();
  private server: Server | undefined;
  url = "";

  constructor(private readonly options: FakeMcpServerOptions = {}) {}

  /** Also starts it again after stop(): at the same URL, but like a restarted process it has forgotten its sessions. */
  async start(): Promise<this> {
    this.sessions.clear();
    this.server = createServer(async (req, res) => {
      this.requests.push({ method: req.method ?? "", headers: req.headers });
      res.on("close", () => {
        if (!res.writableEnded) this.dropped++;
      });
      if (this.options.hang) return;
      const { latencyMs } = this.options;
      if (latencyMs) await new Promise((resolve) => setTimeout(resolve, latencyMs));
      const status = this.options.respond?.();
      if (status) {
        res.writeHead(status).end();
        return;
      }
      const location = this.options.redirect?.(req.url ?? "", req.method ?? "");
      if (location) {
        res.writeHead(307, { location }).end();
        return;
      }
      if (this.options.accept && !this.options.accept(req.headers)) {
        res.writeHead(401).end(this.options.rejection?.(req.headers) ?? "unauthorized");
        return;
      }
      const transport = this.sessions.get(String(req.headers["mcp-session-id"])) ?? (await this.openSession());
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => this.server!.listen(this.url ? Number(new URL(this.url).port) : 0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/mcp`;
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  private async openSession(): Promise<StreamableHTTPServerTransport> {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => void this.sessions.set(id, transport),
      onsessionclosed: (id) => void this.sessions.delete(id),
    });
    const { tools, pageSize, onCall } = this.options;
    const server = new SdkServer({ name: "fake", version: "1.0.0" }, { capabilities: tools ? { tools: {} } : {} });
    if (tools) {
      server.setRequestHandler(ListToolsRequestSchema, (request) => {
        const start = Number(request.params?.cursor ?? 0);
        const end = start + (pageSize ?? tools.length);
        return { tools: tools.slice(start, end), ...(end < tools.length && { nextCursor: String(end) }) };
      });
      server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
        const { name, arguments: args = {} } = request.params;
        this.calls.push({ name, args });
        return (await onCall?.(name, args, signal)) ?? { content: [] };
      });
    }
    await server.connect(transport);
    const { onmessage } = transport;
    transport.onmessage = (message, extra) => {
      if ("method" in message) this.messages.push(message.method);
      onmessage?.(message, extra);
    };
    return transport;
  }
}
