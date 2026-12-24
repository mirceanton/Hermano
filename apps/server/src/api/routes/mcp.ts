import { timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { alerts } from "../../db/schema.js";
import { createMcpServer } from "../../mcp/server.js";
import { notifyDelegationOutcome } from "../../pushover/notify.js";
import { effectiveMcpToken } from "../../settings/effective.js";
import { getSettingsRow } from "../../settings/queries.js";

function bearerMatches(request: FastifyRequest, expected: string): boolean {
  const header = request.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "");
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/**
 * Hermano's MCP server over Streamable HTTP at /mcp, guarded by the global
 * MCP bearer token (HERMANO_MCP_TOKEN, else the Settings page). It's
 * stateless — a fresh server and transport per request — as its only tool
 * needs no session. The auth guard lists it as public, so OIDC never gates
 * it: agents can't log in, the bearer token is their credential.
 */
export function registerMcpRoute(app: FastifyInstance, db: DbClient, config: Config): void {
  app.post("/mcp", async (request, reply) => {
    const token = effectiveMcpToken(config, getSettingsRow(db));
    if (!token) {
      return reply.code(503).send({ error: "the MCP server is disabled: set HERMANO_MCP_TOKEN or the MCP token on the Settings page" });
    }
    if (!bearerMatches(request, token)) {
      return reply.code(401).header("WWW-Authenticate", "Bearer").send({ error: "invalid or missing bearer token" });
    }

    const server = createMcpServer(db, (delegation) => {
      const alert = db.select().from(alerts).where(eq(alerts.id, delegation.alertId)).get();
      if (!alert || !delegation.outcome) return;
      void notifyDelegationOutcome(db, config, alert, delegation.outcome, delegation.summary ?? "", {
        rootCause: delegation.rootCause,
        actionsTaken: delegation.actionsTaken,
        followUp: delegation.followUp,
      }).catch((err) => {
        request.log.error({ err }, `pushover: notifying reported outcome failed for ${alert.fingerprint}`);
      });
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });

    reply.hijack();
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });

  // Stateless: no server-initiated stream (GET) and no session to end (DELETE).
  const methodNotAllowed = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(405)
      .header("Allow", "POST")
      .send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);
}
