import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Agent } from "@hermano/shared";
import {
  agentNameExists,
  createAgent,
  deleteAgent,
  ENV_AGENT_NAME,
  getAgent,
  getEnvAgent,
  listAgents,
  bearerAuth,
  headersAuth,
  NO_AUTH,
  oauthAuth,
  ruleNamesUsingAgent,
  setDefaultAgent,
  updateAgent,
  type StoredAgentAuth,
} from "../../agents/queries.js";
import type { DbClient } from "../../db/client.js";
import type { AgentRow } from "../../db/schema.js";

function toApiAgent(row: AgentRow): Agent {
  return {
    id: row.id,
    name: row.name,
    cardUrl: row.cardUrl,
    auth:
      row.authType === "bearer"
        ? { type: "bearer", tokenSet: Boolean(row.bearerToken) }
        : row.authType === "headers"
          ? { type: "headers", headerNames: Object.keys(row.headers ?? {}) }
          : row.authType === "oauth"
            ? {
                type: "oauth",
                tokenUrl: row.oauthTokenUrl ?? "",
                clientId: row.oauthClientId ?? "",
                secretSet: Boolean(row.oauthClientSecret),
                scope: row.oauthScope,
                audience: row.oauthAudience,
              }
            : { type: "none" },
    isDefault: row.isDefault,
    isEnv: row.isEnv,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

const nameSchema = z.string().trim().min(1, "name is required").max(64, "name must be at most 64 characters");
const cardUrlSchema = z
  .string()
  .trim()
  .url("cardUrl must be a valid URL")
  .refine((v) => /^https?:\/\//i.test(v), "cardUrl must be an http(s) URL");

// A value that's blank (or omitted) means "keep the stored one" when editing — secrets are never sent back to the browser.
const secretSchema = z
  .string()
  .transform((v) => v.trim())
  .optional();
const headerNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, "header names may only contain letters, digits and the characters !#$%&'*+.^_`|~-");

const tokenUrlSchema = z
  .string()
  .trim()
  .min(1, "a token URL is required")
  .url("tokenUrl must be a valid URL")
  .refine((v) => /^https?:\/\//i.test(v), "tokenUrl must be an http(s) URL");
const optionalTextSchema = z
  .string()
  .transform((v) => v.trim())
  .optional();

const authSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }),
  z.object({ type: z.literal("bearer"), token: secretSchema }),
  z.object({
    type: z.literal("headers"),
    headers: z.array(z.object({ name: headerNameSchema, value: secretSchema })).min(1, "add at least one header"),
  }),
  z.object({
    type: z.literal("oauth"),
    tokenUrl: tokenUrlSchema,
    clientId: z.string().trim().min(1, "a client ID is required"),
    clientSecret: secretSchema,
    scope: optionalTextSchema,
    audience: optionalTextSchema,
  }),
]);

const createBodySchema = z.object({ name: nameSchema, cardUrl: cardUrlSchema, auth: authSchema.optional() });
const updateBodySchema = z.object({
  name: nameSchema.optional(),
  cardUrl: cardUrlSchema.optional(),
  auth: authSchema.optional(),
  isDefault: z.literal(true).optional(),
});

type AuthInput = z.infer<typeof authSchema>;

/** Turns submitted auth into its stored form, filling blank secrets from what's currently stored. Returns an error message when a required secret is missing. */
function resolveAuth(input: AuthInput, current: AgentRow | null): StoredAgentAuth | string {
  if (input.type === "none") return NO_AUTH;

  if (input.type === "bearer") {
    const token = input.token || (current?.authType === "bearer" ? current.bearerToken : null);
    return token ? bearerAuth(token) : "a bearer token is required";
  }

  if (input.type === "oauth") {
    const clientSecret = input.clientSecret || (current?.authType === "oauth" ? current.oauthClientSecret : null);
    if (!clientSecret) return "a client secret is required";
    return oauthAuth({ tokenUrl: input.tokenUrl, clientId: input.clientId, clientSecret, scope: input.scope, audience: input.audience });
  }

  const stored = current?.authType === "headers" ? (current.headers ?? {}) : {};
  const headers: Record<string, string> = {};
  for (const { name, value } of input.headers) {
    const resolved = value || stored[name];
    if (!resolved) return `a value is required for header ${name}`;
    headers[name] = resolved;
  }
  return headersAuth(headers);
}

export function registerAgentRoutes(app: FastifyInstance, db: DbClient): void {
  app.get("/api/agents", async (): Promise<Agent[]> => listAgents(db).map(toApiAgent));

  app.post("/api/agents", async (request, reply) => {
    const parsed = createBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid agent payload" });
      return;
    }
    const { name, cardUrl, auth } = parsed.data;
    if (name === ENV_AGENT_NAME || agentNameExists(db, name)) {
      reply.code(409).send({ error: "an agent with this name already exists" });
      return;
    }
    const stored = resolveAuth(auth ?? { type: "none" }, null);
    if (typeof stored === "string") {
      reply.code(400).send({ error: stored });
      return;
    }

    const agent = createAgent(db, { name, cardUrl, ...stored });
    reply.code(201);
    return toApiAgent(agent) satisfies Agent;
  });

  app.patch<{ Params: { id: string } }>("/api/agents/:id", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const parsed = updateBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid agent payload" });
      return;
    }
    const current = getAgent(db, id);
    if (!current) {
      reply.code(404).send({ error: "agent not found" });
      return;
    }
    if (current.isEnv) {
      reply.code(409).send({ error: "this agent is defined by environment variables and cannot be edited here" });
      return;
    }

    const { name, cardUrl, auth, isDefault } = parsed.data;
    if (name !== undefined && (name === ENV_AGENT_NAME || agentNameExists(db, name, id))) {
      reply.code(409).send({ error: "an agent with this name already exists" });
      return;
    }
    if (isDefault && getEnvAgent(db)) {
      reply.code(409).send({ error: "the default agent is defined by environment variables and always stays the default" });
      return;
    }
    const stored = auth ? resolveAuth(auth, current) : undefined;
    if (typeof stored === "string") {
      reply.code(400).send({ error: stored });
      return;
    }

    // Omitted fields are undefined here, which drizzle's .set() skips — so they stay as they are.
    const updated = updateAgent(db, id, { name, cardUrl, ...stored });
    if (isDefault) setDefaultAgent(db, id);
    return toApiAgent(getAgent(db, updated!.id)!) satisfies Agent;
  });

  app.delete<{ Params: { id: string } }>("/api/agents/:id", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const agent = getAgent(db, id);
    if (!agent) {
      reply.code(404).send({ error: "agent not found" });
      return;
    }
    if (agent.isEnv) {
      reply.code(409).send({ error: "this agent is defined by environment variables and cannot be deleted here" });
      return;
    }
    if (agent.isDefault) {
      reply.code(409).send({ error: "the default agent can't be deleted; make another agent the default first" });
      return;
    }

    // Refuse rather than silently rerouting those rules' alerts to a different bot.
    const rules = ruleNamesUsingAgent(db, id);
    if (rules.length > 0) {
      reply.code(409).send({ error: `agent is still used by rule${rules.length > 1 ? "s" : ""}: ${rules.join(", ")}` });
      return;
    }

    deleteAgent(db, id);
    reply.code(204).send();
  });
}
