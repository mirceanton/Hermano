import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import { readSessionCookie } from "./cookie.js";
import { ensureLocalOwner, getUserBySession } from "./session.js";

// The only routes that answer without a session in OIDC mode, as exact route
// patterns; the dashboard's static files are the other exception, marked
// `config.public` where they are registered (see static.ts). Everything else,
// including any route added later, needs a session.
const PUBLIC_ROUTES = new Set([
  "/healthz",
  // Lets the frontend always ask "am I logged in?" without hitting the gate.
  "/api/auth/me",
  "/auth/login",
  "/auth/callback",
  "/auth/logout",
  // Alertmanager and agents can never hold a session cookie or perform the
  // OIDC dance: these two check their own bearer tokens in their handlers.
  "/api/webhook",
  "/mcp",
]);

/**
 * Decided on the route the router matched, never on request.url: the router
 * percent-decodes the path and accepts absolute-form request lines, so the
 * raw URL can spell a protected route in ways a string check would miss. A
 * request no route matched only ever reaches the not-found handler.
 */
function isPublic(request: FastifyRequest): boolean {
  if (request.is404) return true;
  const { url, config } = request.routeOptions;
  return config.public === true || (url !== undefined && PUBLIC_ROUTES.has(url));
}

/**
 * Resolves request.user for every request. In single-user mode (no OIDC
 * configured) every request is the synthetic local owner and nothing is
 * ever rejected — this is what keeps the rest of the app oblivious to
 * which auth mode it's running in. In OIDC mode, unauthenticated requests
 * to any route that isn't public get a 401.
 */
export function registerAuthGuard(app: FastifyInstance, db: DbClient, config: Config): void {
  if (!config.oidc) {
    const localOwner = ensureLocalOwner(db);
    app.addHook("onRequest", async (request) => {
      request.user = localOwner;
    });
    return;
  }

  app.addHook("onRequest", async (request, reply) => {
    const sessionId = readSessionCookie(request);
    const user = sessionId ? getUserBySession(db, sessionId) : null;
    if (user) {
      request.user = user;
    }

    if (!request.user && !isPublic(request)) {
      return reply.code(401).send({ error: "authentication required" });
    }
  });
}
