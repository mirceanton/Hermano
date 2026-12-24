import type { UserRow } from "../db/schema.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the auth guard hook: the local owner (single-user mode) or the session's OIDC user. Undefined on an unauthenticated request to an exempt route. */
    user?: UserRow;
  }
  interface FastifyContextConfig {
    /** Lets the auth guard serve this route without a session. Prefer guard.ts's PUBLIC_ROUTES; this is for routes whose URLs aren't known up front. */
    public?: boolean;
  }
}
