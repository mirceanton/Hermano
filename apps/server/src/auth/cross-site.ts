import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import { effectivePublicUrl } from "../settings/effective.js";
import { getSettingsRow } from "../settings/queries.js";

const READ_METHODS = ["GET", "HEAD", "OPTIONS"];

/**
 * Refuses requests to change something that a browser sends on behalf of
 * another website, which matters most without a login. Requests that don't come from a browser,
 * such as those of scripts and Alertmanager, are not affected. Goes by the route that was matched, since the same URL can be written in many ways.
 */
export function registerCrossSiteGuard(app: FastifyInstance, db: DbClient, config: Config): void {
  app.addHook("onRequest", async (request, reply) => {
    const route = request.routeOptions.url;
    if (!route?.startsWith("/api/") || READ_METHODS.includes(request.method)) return;
    if (isFromAnotherSite(request, () => configuredPublicUrl(db, config))) {
      return reply.code(403).send({
        error: "refused a request that seems to come from another website; if you use a reverse proxy, let it pass on the Host header unchanged, including the port, or set HERMANO_PUBLIC_URL to the address you open Hermano at",
      });
    }
  });
}

/** The public URL as set by the user. Its default is not where a browser on another machine would find Hermano. */
function configuredPublicUrl(db: DbClient, config: Config): string | null {
  const url = effectivePublicUrl(config, getSettingsRow(db));
  return url === config.webBaseUrl ? null : url;
}

function isFromAnotherSite({ headers }: FastifyRequest, publicUrl: () => string | null): boolean {
  const site = headers["sec-fetch-site"];
  // "none" is something the user did, not a website.
  if (site !== undefined) return site !== "same-origin" && site !== "none";

  // Browsers leave that header out when Hermano is opened over plain HTTP.
  const { origin } = headers;
  if (origin === undefined) return false;
  // "null" is what a page that hides its origin sends.
  if (!URL.canParse(origin)) return true;
  const { protocol, host } = new URL(origin);
  // Parsed as well, to drop a default port. The protocol isn't compared: a proxy may have ended TLS.
  const matches = (candidate: string) => URL.canParse(`${protocol}//${candidate}`) && new URL(`${protocol}//${candidate}`).host === host;
  // A proxy that changes Host may give the original one here. Another website can't: browsers don't let it add headers of its own without asking the server first.
  const forwarded = [headers["x-forwarded-host"] ?? []].flat().flatMap((value) => value.split(","));
  if ([headers.host ?? "", ...forwarded].some((candidate) => matches(candidate.trim()))) return false;
  const configured = publicUrl();
  return !configured || !URL.canParse(configured) || new URL(configured).host !== host;
}
