import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import { registerCrossSiteGuard } from "../auth/cross-site.js";
import { registerAuthGuard } from "../auth/guard.js";
import type { Config } from "../config.js";
import type { DbClient } from "../db/client.js";
import { loginSettings } from "../settings/effective.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerHealthRoute } from "./routes/health.js";
import { registerAlertRoutes } from "./routes/alerts.js";
import { registerDelegationRoutes } from "./routes/delegations.js";
import { registerMessageTemplateRoutes } from "./routes/message-template.js";
import { registerOverviewRoute } from "./routes/overview.js";
import { registerProfileRoutes } from "./routes/profiles.js";
import { registerRuleRoutes } from "./routes/rules.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerWebhookRoute } from "./routes/webhook.js";
import { registerStaticSpa } from "./static.js";

export function buildApp(db: DbClient, config: Config, login = loginSettings(db, config)): FastifyInstance {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      transport: process.env.NODE_ENV === "production" ? undefined : { target: "pino-pretty" },
    },
  });

  app.register(cookie, { secret: login.sessionSecret });

  registerHealthRoute(app);
  registerCrossSiteGuard(app, db, config);
  registerAuthGuard(app, db, login.oidc);
  registerAuthRoutes(app, db, login.oidc);
  registerWebhookRoute(app, db, config);
  registerOverviewRoute(app, db);
  registerAlertRoutes(app, db, config);
  registerDelegationRoutes(app, db);
  registerRuleRoutes(app, db, config);
  registerProfileRoutes(app, config);
  registerSettingsRoutes(app, db, config);
  registerMessageTemplateRoutes(app, db, config);

  // Catches every other API path, so that the auth guard treats them like any
  // API route and they never fall through to the SPA.
  app.all("/api/*", async (_request, reply) => reply.code(404).send({ error: "not found" }));

  if (config.staticWebDir) {
    registerStaticSpa(app, config.staticWebDir, config.frameAncestors);
  }

  return app;
}
