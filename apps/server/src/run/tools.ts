import { createHash } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { connectMcpServer, McpServerError, type McpConnection } from "../mcp/client.js";
import type { ProfileConfig, ProfilesConfig } from "../profiles/config.js";
import { toolPolicy } from "../profiles/policy.js";

/** Bounds connecting to a profile's MCP servers, which happens for all of them at once. */
const CONNECT_TIMEOUT_MS = 15_000;
/** The longest tool name Chat Completions accepts. */
const MAX_NAME_LENGTH = 64;

/**
 * The name a tool is offered under: `server__tool`. A name that can't be sent
 * like that, or could also belong to another server's tool, gets a hash. It
 * depends on nothing but the two names, so a call means the same tool
 * whenever, and next to whatever other tools, it is looked up.
 */
export function offeredToolName(server: string, tool: string): string {
  const plain = `${server}__${tool}`;
  const ambiguous = server.includes("__") || server.endsWith("_");
  if (!ambiguous && plain.length <= MAX_NAME_LENGTH && /^[A-Za-z0-9_-]+$/.test(plain)) return plain;
  const hash = createHash("sha256").update(JSON.stringify([server, tool])).digest("hex").slice(0, 8);
  return `${plain.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX_NAME_LENGTH - hash.length - 1)}_${hash}`;
}

/** What may be done with a tool call right now. A refusal is worded for the model. */
export type ToolAccess = { refused: string } | { call: (args: Record<string, unknown>, signal: AbortSignal) => Promise<string> };

/** The MCP tools of one run: which ones the model is offered, and the only way to call them. */
export class RunTools {
  private readonly tools = new Map<string, { server: string; tool: Tool; connection: McpConnection }>();

  private constructor(
    private readonly profile: ProfileConfig,
    private readonly connections: Map<string, McpConnection>,
  ) {
    for (const [server, connection] of connections) {
      for (const tool of connection.tools) this.tools.set(offeredToolName(server, tool.name), { server, tool, connection });
    }
  }

  /** Connects to every MCP server of the profile. Throws an McpServerError naming the ones that can't be reached, or the signal's reason when that aborts. */
  static async connect(config: ProfilesConfig, profile: ProfileConfig, signal: AbortSignal): Promise<RunTools> {
    const names = [...profile.mcpServers.keys()];
    const results = await Promise.allSettled(names.map((name) => connectMcpServer(config.mcpServers.get(name)!, { timeoutMs: CONNECT_TIMEOUT_MS, redact: config.redact, signal })));
    // Kept in the profile's order, so the tools are offered in the same order every time.
    const connections = new Map<string, McpConnection>();
    const problems: string[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") connections.set(names[i]!, result.value);
      else problems.push(`MCP server "${names[i]}" is unreachable: ${result.reason instanceof McpServerError ? result.reason.message : "unexpected error"}`);
    });
    const tools = new RunTools(profile, connections);
    if (signal.aborted || problems.length > 0) void tools.close();
    signal.throwIfAborted();
    if (problems.length > 0) {
      throw new McpServerError(problems.join("; "));
    }
    return tools;
  }

  /** The tools to offer the model: all but the denied ones, which it could never use. */
  definitions(): ChatCompletionFunctionTool[] {
    return [...this.tools]
      .filter(([, { server, tool }]) => toolPolicy(this.profile, server, tool.name) !== "deny")
      .map(([name, { tool }]) => ({
        type: "function",
        function: { name, ...(tool.description && { description: tool.description }), parameters: tool.inputSchema },
      }));
  }

  /** Looks a tool up under the name the model used, applying the policy. Whatever the model was offered, this is where the policy is enforced. */
  access(name: string): ToolAccess {
    const entry = this.tools.get(name);
    if (!entry) return { refused: `there is no tool named "${name}"` };
    switch (toolPolicy(this.profile, entry.server, entry.tool.name)) {
      case "allow":
        return { call: (args, signal) => entry.connection.callTool(entry.tool.name, args, signal) };
      case "ask":
        return { refused: "this tool needs a person's approval, which can't be given during this run; it was not called" };
      case "deny":
        return { refused: "this tool is not allowed by policy; it was not called" };
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.connections.values()].map((connection) => connection.close()));
  }
}
