import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../api/app.js";
import { loadConfig } from "../config.js";
import type { DbClient } from "../db/client.js";
import { createTestDb } from "../db/test-helpers.js";
import { updateSettingsRow } from "../settings/queries.js";

const HOST = "hermano.lan:8080";
const DELEGATE = "/api/alerts/999/delegate";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** Starts the whole app. Returns a function that sends a request without a body, and gives the status of the answer. */
async function start(env: Record<string, string> = {}, db: DbClient = createTestDb()) {
  const app = buildApp(db, loadConfig({ HERMANO_DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", ...env }));
  apps.push(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.address() as AddressInfo;
  // Not fetch(), which doesn't allow setting these headers.
  return (headers: Record<string, string>, path = DELEGATE, method = "POST", body = "") =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest({ port, host: "127.0.0.1", path, method, headers: { host: HOST, ...headers } }, (res) => {
        res.resume().on("end", () => resolve(res.statusCode!));
      });
      req.on("error", reject).end(body);
    });
}

// The alerts and delegations don't exist, so a request that gets through is answered with 404.
describe("cross-site requests", () => {
  it.each([
    [{ "sec-fetch-site": "cross-site" }, 403],
    [{ "sec-fetch-site": "same-site" }, 403],
    [{ "sec-fetch-site": "same-origin" }, 404],
    [{ "sec-fetch-site": "none" }, 404],
    // The browser knows best: a proxy may have changed the host.
    [{ "sec-fetch-site": "same-origin", origin: "https://hermano.example" }, 404],
    [{ "sec-fetch-site": "cross-site", origin: `http://${HOST}` }, 403],
    [{ origin: `http://${HOST}` }, 404],
    [{ origin: "http://other.example" }, 403],
    [{ origin: "http://hermano.lan:9000" }, 403],
    [{ origin: "null" }, 403],
    [{ origin: "https://hermano.lan", host: "hermano.lan:443" }, 404],
    [{ origin: "https://hermano.example", "x-forwarded-host": "hermano.example" }, 404],
    [{ origin: "https://other.example", "x-forwarded-host": "hermano.example" }, 403],
    // Scripts and tools such as curl.
    [{}, 404],
  ] as [Record<string, string>, number][])("answers a POST with %o with %i", async (headers, status) => {
    const send = await start();
    expect(await send(headers)).toBe(status);
  });

  it("are refused by every route that changes something, however its URL is spelled", async () => {
    const send = await start();
    const crossSite = { "sec-fetch-site": "cross-site" };
    for (const path of [
      "/api/alerts/999/delegation/cancel",
      "/api/delegations/999/approve-all",
      "/api/delegations/999/decision",
      "/api/rules",
      "/api/webhook",
      `${DELEGATE}?x=/api/webhook`,
      "/%61pi/alerts/999/delegate",
      "/api/%61lerts/999/delegate",
      `http://${HOST}${DELEGATE}`,
    ]) {
      expect([path, await send(crossSite, path)]).toEqual([path, 403]);
    }
    expect(await send(crossSite, "/api/rules/999", "DELETE")).toBe(403);
    expect(await send(crossSite, "/api/rules/999", "PATCH")).toBe(403);
    expect(await send(crossSite, "/api/settings", "PATCH")).toBe(403);
  });

  it("may read", async () => {
    const send = await start();
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { origin: "http://other.example" }] as Record<string, string>[]) {
      expect(await send(headers, "/api/overview", "GET")).toBe(200);
      expect(await send(headers, "/api/overview", "HEAD")).toBe(200);
    }
  });

  it("don't include those of Alertmanager, even with a login", async () => {
    const oidc = { OIDC_ISSUER_URL: "https://auth.example", OIDC_CLIENT_ID: "hermano", OIDC_CLIENT_SECRET: "x", SESSION_SECRET: "x".repeat(32) };
    for (const env of [{}, oidc]) {
      const send = await start(env as Record<string, string>);
      expect(await send({ "content-type": "application/json", "user-agent": "Alertmanager/0.28.0" }, "/api/webhook", "POST", '{"alerts":[]}')).toBe(200);
      // What a page can send without asking first.
      expect(await send({ "content-type": "text/plain" }, "/api/webhook", "POST", '{"alerts":[]}')).toBe(400);
      expect(await send({ "content-type": "application/x-www-form-urlencoded" }, "/api/webhook", "POST", "alerts=")).toBe(415);
    }
  });

  it("don't include those from the public URL, set in the environment or on the Settings page", async () => {
    const origin = "https://hermano.example";
    expect(await (await start({ HERMANO_PUBLIC_URL: origin }))({ origin })).toBe(404);

    const db = createTestDb();
    const send = await start({}, db);
    expect(await send({ origin })).toBe(403);
    updateSettingsRow(db, { publicUrl: origin });
    expect(await send({ origin })).toBe(404);
  });
});
