import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerStaticSpa } from "./static.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "hermano-web-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<p>app</p>");
  writeFileSync(join(dir, "assets", "app.js"), "1");
});
afterAll(() => rmSync(dir, { recursive: true }));

describe("registerStaticSpa", () => {
  it.each([
    [[], "frame-ancestors 'self'"],
    [["https://home.example", "http://nas.lan:3000"], "frame-ancestors 'self' https://home.example http://nas.lan:3000"],
  ])("lets only its own pages and %j frame every page", async (ancestors, policy) => {
    const app = Fastify();
    registerStaticSpa(app, dir, ancestors);
    for (const url of ["/", "/index.html", "/alerts/3"]) {
      const response = await app.inject(url);
      expect([url, response.statusCode, response.body, response.headers["content-security-policy"]]).toEqual([url, 200, "<p>app</p>", policy]);
    }
    expect((await app.inject("/assets/app.js")).headers["content-security-policy"]).toBeUndefined();
    expect((await app.inject("/api/none")).statusCode).toBe(404);
  });
});
