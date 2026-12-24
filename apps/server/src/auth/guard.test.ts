import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../api/app.js";
import { loadConfig } from "../config.js";
import { createTestDb } from "../db/test-helpers.js";
import { parseProfilesConfig } from "../profiles/config.js";
import { SESSION_COOKIE_NAME } from "./constants.js";
import { createSession, upsertOidcUser } from "./session.js";

const { registeredRoutes } = vi.hoisted(() => ({ registeredRoutes: [] as { method: string; url: string }[] }));

// buildApp registers its routes before returning, so the only way to see all
// of them without a production seam is an onRoute hook added at creation.
vi.mock("fastify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fastify")>();
  const create = (options?: FastifyServerOptions) => {
    const app = actual.default(options);
    app.addHook("onRoute", ({ method, url }) => {
      for (const m of [method].flat()) registeredRoutes.push({ method: m, url });
    });
    return app;
  };
  return { ...actual, default: create };
});

const OIDC_ENV = {
  OIDC_ISSUER_URL: "https://keycloak.test/realms/Homelab",
  OIDC_CLIENT_ID: "hermano",
  OIDC_CLIENT_SECRET: "secret",
  SESSION_SECRET: "x".repeat(32),
};

// Some routes are only there with a config file.
const PROFILES = parseProfilesConfig("mcpServers:\n  k8s: { url: http://k8s.test/mcp }", {});

const UNAUTHENTICATED = { error: "authentication required" };

let webDir: string;
let app: FastifyInstance;

async function start(env: Record<string, string> = OIDC_ENV, addRoutes?: (app: FastifyInstance) => void) {
  const db = createTestDb();
  const config = loadConfig({ HERMANO_DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", STATIC_WEB_DIR: webDir, ...env });
  app = buildApp(db, { ...config, profiles: PROFILES });
  addRoutes?.(app);
  await app.ready();
  return db;
}

beforeEach(() => {
  registeredRoutes.length = 0;
  webDir = mkdtempSync(join(tmpdir(), "hermano-web-"));
  mkdirSync(join(webDir, "assets"));
  writeFileSync(join(webDir, "index.html"), "<title>SPA</title>");
  writeFileSync(join(webDir, "assets", "app.js"), "// app");
});

afterEach(async () => {
  await app.close();
  rmSync(webDir, { recursive: true });
});

/** Sends a request line verbatim, which inject() and fetch() would normalize. */
function rawRequest(requestLine: string): Promise<string> {
  const { port } = app.server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    let response = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(`${requestLine} HTTP/1.1\r\nHost: hermano.test\r\nConnection: close\r\n\r\n`));
    socket.on("data", (chunk) => (response += chunk));
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

describe("auth guard in OIDC mode, without a session", () => {
  it("rejects every registered route except the public ones", async () => {
    await start();
    const open: string[] = [];
    for (const { method, url } of registeredRoutes) {
      const response = await app.inject({ method: method as "GET", url: url.replace(/:\w+/g, "1") });
      // No webhook secret is configured here, so any 401 is the guard's.
      if (response.statusCode !== 401) open.push(`${method} ${url}`);
    }

    // A route showing up here is reachable by anyone: add it only if that is intended.
    expect(open.sort()).toEqual(
      [
        "GET /healthz",
        "HEAD /healthz",
        "GET /api/auth/me",
        "HEAD /api/auth/me",
        "GET /auth/login",
        "HEAD /auth/login",
        "GET /auth/callback",
        "HEAD /auth/callback",
        "POST /auth/logout",
        "POST /api/webhook",
        "GET /",
        "HEAD /",
        "GET /index.html",
        "HEAD /index.html",
        "GET /assets/app.js",
        "HEAD /assets/app.js",
      ].sort(),
    );
  });

  it("rejects every protected route, however its URL is spelled", async () => {
    await start();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const isPublic = (url: string) => !url.startsWith("/api/") || ["/api/auth/me", "/api/webhook"].includes(url);
    const routes = registeredRoutes.filter(({ url }) => !isPublic(url));
    expect(routes).toContainEqual({ method: "POST", url: "/api/mcp-servers/:name/status" });

    const requests = routes.flatMap(({ method, url }) => {
      const path = url.replace(/:\w+/g, "1").replace("*", "nope");
      const spellings = [path, path.replace("a", "%61"), path.replace("/api/", "/ap%69/"), `http://hermano.test${path}`, `${path}?x=/api/webhook`, `${path}#/healthz`, `${path};/healthz`];
      return spellings.map((spelling) => `${method} ${spelling}`);
    });
    const statuses = await Promise.all(requests.map(async (request) => [request, (await rawRequest(request)).split(" ")[1]]));
    expect(statuses.filter(([, status]) => status !== "401")).toEqual([]);
  });

  it("rejects a route nobody thought of, wherever it is", async () => {
    await start(OIDC_ENV, (app) => {
      app.get("/api/later", async () => "secret");
      app.get("/later", async () => "secret");
      app.register(async (scope) => scope.get("/", async () => "secret"), { prefix: "/plugin" });
    });
    for (const url of ["/api/later", "/later", "/%6cater", "/plugin"]) {
      expect([url, (await app.inject({ url })).statusCode]).toEqual([url, 401]);
    }
  });

  it.each([
    "/api/delegations",
    "/%61pi/delegations",
    "/%61%70%69/settings",
    "/ap%69/alerts?status=resolved",
    "/api/%64elegations",
    "http://hermano.test/api/delegations",
    "/api/delegations/",
    "/api//delegations",
    "/api/nope",
    "/%61pi/nope",
    "/api/webhookX",
    "/api/auth/me/x",
    "/api/auth/mexico",
  ])("answers GET and HEAD %s with a 401", async (url) => {
    await start();
    await app.listen({ port: 0, host: "127.0.0.1" });

    const get = await rawRequest(`GET ${url}`);
    expect(get).toMatch(/^HTTP\/1\.1 401 /);
    expect(get).toContain(JSON.stringify(UNAUTHENTICATED));
    expect(await rawRequest(`HEAD ${url}`)).toMatch(/^HTTP\/1\.1 401 /);
  });

  it.each(["/%61pi/alerts/1/delegate", "/%61pi/delegations/1/decision", "/%61pi/delegations/1/approve-all", "/api/webhook/x"])("answers POST %s with a 401", async (url) => {
    await start();
    const response = await app.inject({ method: "POST", url, payload: {} });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(UNAUTHENTICATED);
  });

  it.each(["//api/delegations", "/API/delegations", "/api%2Fdelegations", "/alerts/3"])("treats %s, which no route matches, as a dashboard page", async (url) => {
    await start();
    await app.listen({ port: 0, host: "127.0.0.1" });
    expect(await rawRequest(`GET ${url}`)).toContain("<title>SPA</title>");
  });
});

describe("auth guard with a user", () => {
  it("lets a logged-in OIDC user through, and answers 404 for unknown API paths", async () => {
    const db = await start();
    const session = createSession(db, upsertOidcUser(db, { sub: "alice" }).id);
    const cookies = { [SESSION_COOKIE_NAME]: app.signCookie(session.id) };

    expect((await app.inject({ url: "/api/delegations", cookies })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/nope", cookies })).statusCode).toBe(404);
    expect((await app.inject({ url: "/api/delegations", cookies: { [SESSION_COOKIE_NAME]: session.id } })).statusCode).toBe(401);
  });

  it("never asks for a session in single-user mode", async () => {
    await start({});
    expect((await app.inject({ url: "/api/delegations" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/nope" })).statusCode).toBe(404);
  });
});
