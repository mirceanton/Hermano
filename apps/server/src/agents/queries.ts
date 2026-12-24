import { and, asc, eq, isNull, ne } from "drizzle-orm";
import type { AgentAuthType } from "@hermano/shared";
import type { EnvAgentConfig } from "../config.js";
import type { DbClient } from "../db/client.js";
import { agents, delegationRules, type AgentRow } from "../db/schema.js";

/** Name of the agent defined by HERMANO_AGENT_URL / HERMANO_AGENT_TOKEN. Reserved: no other agent may use it. */
export const ENV_AGENT_NAME = "default (env)";

/** How an agent authenticates, in the shape it's stored in. */
export interface StoredAgentAuth {
  authType: AgentAuthType;
  bearerToken: string | null;
  headers: Record<string, string> | null;
  oauthTokenUrl: string | null;
  oauthClientId: string | null;
  oauthClientSecret: string | null;
  oauthScope: string | null;
  oauthAudience: string | null;
}

const NO_OAUTH = { oauthTokenUrl: null, oauthClientId: null, oauthClientSecret: null, oauthScope: null, oauthAudience: null } as const;

export const NO_AUTH: StoredAgentAuth = { authType: "none", bearerToken: null, headers: null, ...NO_OAUTH };

export function bearerAuth(bearerToken: string): StoredAgentAuth {
  return { authType: "bearer", bearerToken, headers: null, ...NO_OAUTH };
}

export function headersAuth(headers: Record<string, string>): StoredAgentAuth {
  return { authType: "headers", bearerToken: null, headers, ...NO_OAUTH };
}

export function oauthAuth(oauth: { tokenUrl: string; clientId: string; clientSecret: string; scope?: string | null | undefined; audience?: string | null | undefined }): StoredAgentAuth {
  return {
    authType: "oauth",
    bearerToken: null,
    headers: null,
    oauthTokenUrl: oauth.tokenUrl,
    oauthClientId: oauth.clientId,
    oauthClientSecret: oauth.clientSecret,
    oauthScope: oauth.scope || null,
    oauthAudience: oauth.audience || null,
  };
}

export function listAgents(db: DbClient): AgentRow[] {
  return db.select().from(agents).orderBy(asc(agents.name)).all();
}

/** Anything that can run a select: the client itself, or a transaction on it. */
type Reader = Pick<DbClient, "select">;

export function getAgent(db: Reader, id: number): AgentRow | null {
  return db.select().from(agents).where(eq(agents.id, id)).get() ?? null;
}

export function getDefaultAgent(db: Reader): AgentRow | null {
  return db.select().from(agents).where(eq(agents.isDefault, true)).get() ?? null;
}

export function getEnvAgent(db: Reader): AgentRow | null {
  return db.select().from(agents).where(eq(agents.isEnv, true)).get() ?? null;
}

/** The agent a delegation should go to: the rule's own, else the default. Null when neither exists. */
export function resolveAgent(db: Reader, ruleAgentId: number | null | undefined): AgentRow | null {
  return (ruleAgentId == null ? null : getAgent(db, ruleAgentId)) ?? getDefaultAgent(db);
}

/** Creates an agent. The first agent ever created becomes the default; later ones never do (use setDefaultAgent). */
export function createAgent(db: DbClient, input: { name: string; cardUrl: string } & StoredAgentAuth): AgentRow {
  const now = new Date();
  return db.transaction((tx) =>
    tx
      .insert(agents)
      .values({ ...input, isDefault: getDefaultAgent(tx) == null, createdAt: now, updatedAt: now })
      .returning()
      .get(),
  );
}

export function updateAgent(
  db: DbClient,
  id: number,
  patch: { name?: string | undefined; cardUrl?: string | undefined } & Partial<StoredAgentAuth>,
): AgentRow | null {
  const rows = db
    .update(agents)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(agents.id, id))
    .returning()
    .all();
  return rows[0] ?? null;
}

/** Makes this agent the one and only default. Returns false if it doesn't exist. */
export function setDefaultAgent(db: DbClient, id: number): boolean {
  return db.transaction((tx) => {
    if (!getAgent(tx, id)) return false;
    // The partial unique index allows only one default row at a time, so the old one is cleared first.
    tx.update(agents).set({ isDefault: false }).where(and(eq(agents.isDefault, true), ne(agents.id, id))).run();
    tx.update(agents).set({ isDefault: true, updatedAt: new Date() }).where(eq(agents.id, id)).run();
    return true;
  });
}

export function deleteAgent(db: DbClient, id: number): boolean {
  return db.delete(agents).where(eq(agents.id, id)).returning().all().length > 0;
}

/** Reports whether another agent (other than excludeId, used when editing an agent against itself) already uses this exact name. */
export function agentNameExists(db: DbClient, name: string, excludeId?: number): boolean {
  const sameName = eq(agents.name, name);
  const row = db
    .select({ id: agents.id })
    .from(agents)
    .where(excludeId == null ? sameName : and(sameName, ne(agents.id, excludeId)))
    .get();
  return row != null;
}

/** Names of every rule (enabled or not) that routes to this agent — what blocks deleting it. */
export function ruleNamesUsingAgent(db: DbClient, agentId: number): string[] {
  return db
    .select({ name: delegationRules.name })
    .from(delegationRules)
    .where(eq(delegationRules.agentId, agentId))
    .all()
    .map((row) => row.name);
}

/**
 * Makes the stored agents match the environment at startup: with
 * HERMANO_AGENT_URL set, the `default (env)` agent is created or updated and
 * made the default; with it unset, a `default (env)` agent left over from an
 * earlier boot is removed (rules still pointing at it fall back to the
 * default) and, if that leaves no default, the oldest remaining agent
 * becomes it, so there is always exactly one default while any agent exists.
 */
export function syncEnvAgent(db: DbClient, env: EnvAgentConfig | null): void {
  db.transaction((tx) => {
    const existing = getEnvAgent(tx);

    if (!env) {
      if (existing) {
        tx.update(delegationRules).set({ agentId: null }).where(eq(delegationRules.agentId, existing.id)).run();
        tx.delete(agents).where(eq(agents.id, existing.id)).run();
      }
      if (!getDefaultAgent(tx)) {
        const oldest = tx.select().from(agents).orderBy(asc(agents.id)).limit(1).get();
        if (oldest) tx.update(agents).set({ isDefault: true }).where(eq(agents.id, oldest.id)).run();
      }
      return;
    }

    // A user-made agent can't squat on the reserved name, but one made before this feature may; move it aside.
    const squatter = tx.select().from(agents).where(and(eq(agents.name, ENV_AGENT_NAME), eq(agents.isEnv, false))).get();
    if (squatter) tx.update(agents).set({ name: `${ENV_AGENT_NAME} (renamed)` }).where(eq(agents.id, squatter.id)).run();

    const now = new Date();
    const auth: StoredAgentAuth = env.oauth ? oauthAuth(env.oauth) : env.token ? bearerAuth(env.token) : NO_AUTH;
    tx.update(agents).set({ isDefault: false }).where(and(eq(agents.isDefault, true), ne(agents.isEnv, true))).run();
    if (existing) {
      tx.update(agents)
        .set({ name: ENV_AGENT_NAME, cardUrl: env.cardUrl, ...auth, isDefault: true, updatedAt: now })
        .where(eq(agents.id, existing.id))
        .run();
    } else {
      tx.insert(agents)
        .values({ name: ENV_AGENT_NAME, cardUrl: env.cardUrl, ...auth, isDefault: true, isEnv: true, createdAt: now, updatedAt: now })
        .run();
    }
  });
}

/**
 * A startup warning when delegation rules exist but there is no default agent
 * to send their alerts to (e.g. rules carried over from before A2A agents
 * replaced Hermes profiles, whose migration drops every rule's agent). Null
 * when all is well. Rules pinned to a specific agent or a profile still work, so only a
 * rule with neither counts, and only while there is no default profile to handle it.
 */
export function rulesWithoutAgentWarning(db: DbClient, defaultProfile: string | null = null): string | null {
  if (defaultProfile != null || getDefaultAgent(db)) return null;
  const orphaned = db.select({ name: delegationRules.name }).from(delegationRules).where(and(isNull(delegationRules.agentId), isNull(delegationRules.profile))).all();
  if (orphaned.length === 0) return null;
  const names = orphaned.map((rule) => `"${rule.name}"`).join(", ");
  return `${orphaned.length} delegation rule(s) (${names}) have no agent and no default agent is configured, so matching alerts will fail to dispatch — add an agent on the Settings page or set HERMANO_AGENT_URL`;
}
