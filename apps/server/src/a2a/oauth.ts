/** OAuth2 client-credentials (RFC 6749 §4.4) access tokens for an agent, cached in memory. */

/** Refresh this long before the token actually expires, so a call never starts with one about to lapse. */
const REFRESH_MARGIN_MS = 60_000;
/** Bounds each call to the token endpoint. */
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;
/** Lifetime assumed when the endpoint omits `expires_in`. */
const DEFAULT_LIFETIME_MS = 5 * 60_000;

export interface OAuthClientCredentials {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope?: string | null | undefined;
  audience?: string | null | undefined;
}

/** A failure to obtain a token. The message is safe to show: it never contains the client secret. */
export class OAuthTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OAuthTokenError";
  }
}

/**
 * Fetches and caches the access token for one set of client credentials. Concurrent
 * callers share a single request to the token endpoint.
 */
export class OAuthTokenProvider {
  private cached: { token: string; refreshAt: number } | undefined;
  private inFlight: Promise<string> | undefined;

  constructor(
    private readonly credentials: OAuthClientCredentials,
    private readonly now: () => number = Date.now,
  ) {}

  /** The cached token, or a freshly fetched one when none is cached or it is about to expire. */
  getToken(): Promise<string> {
    if (this.cached && this.now() < this.cached.refreshAt) return Promise.resolve(this.cached.token);
    return this.fetchShared();
  }

  /** Drops the cached token after the agent rejected it; a no-op if a newer token has replaced it meanwhile. */
  invalidate(rejectedToken: string): void {
    if (this.cached?.token === rejectedToken) this.cached = undefined;
  }

  private fetchShared(): Promise<string> {
    this.inFlight ??= this.fetchToken().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async fetchToken(): Promise<string> {
    const { tokenUrl, clientId, clientSecret, scope, audience } = this.credentials;
    const form = new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret });
    if (scope) form.set("scope", scope);
    if (audience) form.set("audience", audience);

    let response: Response;
    try {
      response = await fetch(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: form,
        redirect: "error",
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const reason = err instanceof Error && err.name === "TimeoutError" ? "timed out" : "request failed";
      throw new OAuthTokenError(`OAuth token request to ${describeUrl(tokenUrl)} ${reason}`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }
    const body = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;

    if (!response.ok) {
      // Only the standard error fields are quoted, never the raw body.
      const detail = [body.error, body.error_description].filter((v): v is string => typeof v === "string" && v !== "").join(": ");
      throw new OAuthTokenError(`OAuth token endpoint ${describeUrl(tokenUrl)} returned HTTP ${response.status}${detail ? ` (${detail.slice(0, 200)})` : ""}`);
    }
    if (typeof body.access_token !== "string" || body.access_token === "") {
      throw new OAuthTokenError(`OAuth token endpoint ${describeUrl(tokenUrl)} returned no access_token`);
    }

    const lifetimeMs = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in * 1000 : DEFAULT_LIFETIME_MS;
    // A very short-lived token is still reused for half its life rather than refetched on every call.
    const margin = Math.min(REFRESH_MARGIN_MS, lifetimeMs / 2);
    this.cached = { token: body.access_token, refreshAt: this.now() + lifetimeMs - margin };
    return body.access_token;
  }
}

/** Origin and path of a URL, without any credentials or query it might carry. */
function describeUrl(url: string): string {
  try {
    const { origin, pathname } = new URL(url);
    return `${origin}${pathname}`;
  } catch {
    return "(invalid URL)";
  }
}

const providers = new Map<string, OAuthTokenProvider>();

/**
 * The shared provider for these credentials. Clients are built per call, so the
 * token cache lives here, keyed on the full credentials: editing an agent's
 * settings therefore never reuses a token fetched with the old ones.
 */
export function oauthProviderFor(credentials: OAuthClientCredentials): OAuthTokenProvider {
  const key = JSON.stringify([credentials.tokenUrl, credentials.clientId, credentials.clientSecret, credentials.scope ?? "", credentials.audience ?? ""]);
  let provider = providers.get(key);
  if (!provider) {
    provider = new OAuthTokenProvider(credentials);
    providers.set(key, provider);
  }
  return provider;
}
