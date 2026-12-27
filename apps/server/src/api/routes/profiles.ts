import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { McpServerStatus, ProfilesResponse, ToolPolicySetting } from "@hermano/shared";
import type { Config } from "../../config.js";
import { listMcpTools } from "../../mcp/client.js";
import { McpStatusChecker } from "../../mcp/status.js";
import type { ProfilesConfig, ToolSetting } from "../../profiles/config.js";
import { editSetting, toolSetting } from "../../profiles/policy.js";
import { editToolName } from "../../run/edit.js";

/** How long the Profiles page waits for one MCP server before showing it as unreachable. */
const DISCOVERY_TIMEOUT_MS = 10_000;

const toResponseSetting = (setting: ToolSetting): ToolPolicySetting =>
  typeof setting === "string" ? setting : setting.map(({ shownWhen, policy }) => ({ when: shownWhen, policy }));

// Built field by field: the config itself holds secrets.
function toProfilesResponse(config: ProfilesConfig | null): ProfilesResponse {
  if (!config) return { configured: false, profiles: [], mcpServers: [] };
  return {
    configured: true,
    profiles: [...config.profiles.values()].map((profile) => ({
      name: profile.name,
      isDefault: profile.isDefault,
      llm: profile.llm,
      model: profile.model,
      contextLimit: profile.contextLimit,
      systemPrompt: profile.systemPrompt,
      defaultPolicy: profile.defaultPolicy,
      mcpServers: [...profile.mcpServers].map(([name, tools]) => ({ name, toolPolicies: Object.fromEntries(Object.entries(tools).map(([tool, setting]) => [tool, toResponseSetting(setting)])) })),
    })),
    mcpServers: [...config.mcpServers.values()].map((server) => ({ name: server.name, url: server.displayUrl, authType: server.auth.type })),
  };
}

async function checkServer(config: ProfilesConfig, name: string, timeoutMs: number, log: FastifyBaseLogger): Promise<McpServerStatus> {
  const users = [...config.profiles.values()].filter((profile) => profile.mcpServers.has(name));
  const server = config.mcpServers.get(name)!;
  const { fileEdits } = server;
  try {
    const { tools, omittedTools } = await listMcpTools(server, { timeoutMs, redact: config.redact, redactName: config.redactName });
    return {
      status: "reachable",
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        readOnly: tool.annotations?.readOnlyHint === true,
        policies: Object.fromEntries(users.map((profile) => [profile.name, toResponseSetting(toolSetting(profile, name, tool.name))])),
      })),
      omittedTools,
      ...(fileEdits && {
        fileEdits: {
          name: editToolName(name),
          ...fileEdits,
          missing: [fileEdits.read, fileEdits.write].filter((needed) => !tools.some((tool) => tool.name === needed)),
          policies: Object.fromEntries(users.map((profile) => [profile.name, toResponseSetting(editSetting(profile, name, fileEdits))])),
        },
      }),
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn(`MCP server ${name} is unreachable: ${error}`);
    return { status: "unreachable", error };
  }
}

export function registerProfileRoutes(app: FastifyInstance, { profiles: config }: Pick<Config, "profiles">, discoveryTimeoutMs = DISCOVERY_TIMEOUT_MS): void {
  app.get("/api/profiles", async (): Promise<ProfilesResponse> => toProfilesResponse(config));

  if (!config) return;
  const checker = new McpStatusChecker((name) => checkServer(config, name, discoveryTimeoutMs, app.log));

  // Both answer at once, with "checking" until the result is in. POST checks again even if there is a recent result.
  const statusRoute = (read: (name: string) => McpServerStatus) => async (request: FastifyRequest<{ Params: { name: string } }>, reply: FastifyReply) => {
    const { name } = request.params;
    if (!config.mcpServers.has(name)) return reply.code(404).send({ error: "MCP server not found" });
    return read(name);
  };
  app.get("/api/mcp-servers/:name/status", statusRoute((name) => checker.get(name)));
  app.post("/api/mcp-servers/:name/status", statusRoute((name) => checker.start(name)));
}
