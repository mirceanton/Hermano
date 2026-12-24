import type { FastifyInstance } from "fastify";
import type { McpServerStatus, ProfilesResponse } from "@hermano/shared";
import type { Config } from "../../config.js";
import { listMcpTools } from "../../mcp/client.js";
import type { ProfilesConfig } from "../../profiles/config.js";
import { toolPolicy } from "../../profiles/policy.js";

/** How long the Profiles page waits for one MCP server before showing it as unreachable. */
const DISCOVERY_TIMEOUT_MS = 10_000;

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
      systemPrompt: profile.systemPrompt,
      defaultPolicy: profile.defaultPolicy,
      mcpServers: [...profile.mcpServers].map(([name, toolPolicies]) => ({ name, toolPolicies })),
    })),
    mcpServers: [...config.mcpServers.values()].map((server) => ({ name: server.name, url: server.displayUrl, authType: server.auth.type })),
  };
}

export function registerProfileRoutes(app: FastifyInstance, { profiles: config }: Pick<Config, "profiles">, discoveryTimeoutMs = DISCOVERY_TIMEOUT_MS): void {
  app.get("/api/profiles", async (): Promise<ProfilesResponse> => toProfilesResponse(config));

  // One request per server, so a slow or unreachable one holds up nothing else on the page.
  app.get<{ Params: { name: string } }>("/api/mcp-servers/:name/status", async (request, reply) => {
    const server = config?.mcpServers.get(request.params.name);
    if (!config || !server) {
      reply.code(404).send({ error: "MCP server not found" });
      return;
    }

    const users = [...config.profiles.values()].filter((profile) => profile.mcpServers.has(server.name));
    try {
      const tools = await listMcpTools(server, { timeoutMs: discoveryTimeoutMs, redact: config.redact });
      return {
        status: "reachable",
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description ?? "",
          readOnly: tool.annotations?.readOnlyHint === true,
          policies: Object.fromEntries(users.map((profile) => [profile.name, toolPolicy(profile, server.name, tool.name)])),
        })),
      } satisfies McpServerStatus;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      request.log.warn(`MCP server ${server.name} is unreachable: ${error}`);
      return { status: "unreachable", error } satisfies McpServerStatus;
    }
  });
}
