import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import type { Configuration } from "openid-client";
import type { OidcConfig } from "../config.js";

const { discoveryMock } = vi.hoisted(() => ({ discoveryMock: vi.fn() }));

vi.mock("openid-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openid-client")>();
  return { ...actual, discovery: discoveryMock };
});

const oidcConfig: OidcConfig = {
  issuerUrl: "https://keycloak.test/realms/Homelab",
  clientId: "hermano",
  clientSecret: "secret",
  redirectUrl: "https://hermano.test/auth/callback",
  requiredGroup: null,
  groupsClaim: "groups",
};

function fakeLog(): FastifyBaseLogger {
  return { error: vi.fn() } as unknown as FastifyBaseLogger;
}

beforeEach(() => {
  // A fresh module instance per test gives each one a pristine
  // (uninitialized) discoveredConfig, since that state is a module-level
  // singleton by design (see oidc.ts) — discoveryMock itself lives outside
  // the module graph vi.resetModules() clears, so it stays the one the
  // freshly re-imported oidc.ts resolves "openid-client" to.
  vi.resetModules();
  discoveryMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("initOidcClient", () => {
  it("resolves immediately without retrying when discovery succeeds on the first attempt", async () => {
    const { initOidcClient, getOidcClient } = await import("./oidc.js");
    const config = {} as Configuration;
    discoveryMock.mockResolvedValue(config);
    const log = fakeLog();

    const ready = await initOidcClient(oidcConfig, log);

    expect(ready).toBe(true);
    expect(discoveryMock).toHaveBeenCalledTimes(1);
    expect(getOidcClient()).toBe(config);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("retries a transient discovery failure with backoff and succeeds once it clears", async () => {
    vi.useFakeTimers();
    const { initOidcClient, getOidcClient } = await import("./oidc.js");
    const config = {} as Configuration;
    let calls = 0;
    discoveryMock.mockImplementation(async () => {
      calls++;
      if (calls < 3) throw new Error("503 from Keycloak");
      return config;
    });
    const log = fakeLog();

    const initPromise = initOidcClient(oidcConfig, log);
    await vi.runAllTimersAsync();
    const ready = await initPromise;

    expect(ready).toBe(true);
    expect(calls).toBe(3);
    expect(getOidcClient()).toBe(config);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("gives up after exhausting the retry budget, logs once, and leaves getOidcClient throwing", async () => {
    vi.useFakeTimers();
    const { initOidcClient, getOidcClient } = await import("./oidc.js");
    discoveryMock.mockRejectedValue(new Error("404 from /.well-known/openid-configuration"));
    const log = fakeLog();

    const initPromise = initOidcClient(oidcConfig, log);
    await vi.runAllTimersAsync();
    const ready = await initPromise;

    expect(ready).toBe(false);
    expect(discoveryMock).toHaveBeenCalledTimes(5);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(() => getOidcClient()).toThrow(/OIDC is not available/);
  });
});

describe("isUserAllowed", () => {
  it("allows everyone when no group is required", async () => {
    const { isUserAllowed } = await import("./oidc.js");
    expect(isUserAllowed({}, oidcConfig)).toBe(true);
  });

  it("allows a user whose groups claim contains the required group", async () => {
    const { isUserAllowed } = await import("./oidc.js");
    const cfg = { ...oidcConfig, requiredGroup: "ai" };
    expect(isUserAllowed({ groups: ["staff", "ai"] }, cfg)).toBe(true);
  });

  it("rejects a user without the group, with a missing claim, or with a non-array junk claim", async () => {
    const { isUserAllowed } = await import("./oidc.js");
    const cfg = { ...oidcConfig, requiredGroup: "ai" };
    expect(isUserAllowed({ groups: ["staff"] }, cfg)).toBe(false);
    expect(isUserAllowed({}, cfg)).toBe(false);
    expect(isUserAllowed({ groups: 42 }, cfg)).toBe(false);
  });

  it("accepts a single-string claim and Keycloak full group paths", async () => {
    const { isUserAllowed } = await import("./oidc.js");
    const cfg = { ...oidcConfig, requiredGroup: "ai" };
    expect(isUserAllowed({ groups: "ai" }, cfg)).toBe(true);
    expect(isUserAllowed({ groups: ["/ai"] }, cfg)).toBe(true);
    expect(isUserAllowed({ groups: ["/ai"] }, { ...cfg, requiredGroup: "/ai" })).toBe(true);
  });

  it("supports a custom claim name and dotted paths into nested claims", async () => {
    const { isUserAllowed } = await import("./oidc.js");
    const claims = { resource_access: { hermano: { roles: ["admin"] } }, roles: ["x"] };
    const nested = { ...oidcConfig, requiredGroup: "admin", groupsClaim: "resource_access.hermano.roles" };
    expect(isUserAllowed(claims, nested)).toBe(true);
    expect(isUserAllowed(claims, { ...nested, requiredGroup: "other" })).toBe(false);
    expect(isUserAllowed(claims, { ...oidcConfig, requiredGroup: "x", groupsClaim: "roles" })).toBe(true);
  });
});
