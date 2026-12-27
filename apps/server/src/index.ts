import { buildApp } from "./api/app.js";
import { initOidcClient } from "./auth/oidc.js";
import { loadConfig } from "./config.js";
import { createDbClient } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { resumeRunningDelegations, startSweeper } from "./delegate/delegate.js";
import { startReconciler } from "./reconcile/reconcile.js";
import { rulesWithMissingProfileWarning } from "./rules/queries.js";
import { loginSettings } from "./settings/effective.js";
import { shutDown } from "./shutdown.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDbClient(config.databasePath);
  runMigrations(db);

  // Read once: a login changed on the Settings page takes effect at the next restart.
  const login = loginSettings(db, config);

  // Built before OIDC discovery below so a boot-time discovery failure
  // (see initOidcClient) still leaves a working app.log to report through
  // and, more importantly, a server that comes up regardless — discovery
  // failing must never take alert ingestion and the dashboard down with it.
  const app = buildApp(db, config, login);

  const oidcReady = login.oidc ? await initOidcClient(login.oidc, app.log) : false;
  app.log.info(
    !login.oidc
      ? "single-user mode (no OIDC configured)"
      : oidcReady
        ? `OIDC auth enabled (issuer: ${login.oidc.issuerUrl})`
        : `OIDC auth configured (issuer: ${login.oidc.issuerUrl}) but discovery did not complete — login is unavailable until the next restart`,
  );
  app.log.info(
    config.profiles
      ? `config file loaded: ${config.profiles.profiles.size} profile(s), ${config.profiles.mcpServers.size} MCP server(s), ${config.profiles.llms.size} LLM connection(s)`
      : "no config file (HERMANO_CONFIG_FILE unset) — no profiles are defined",
  );
  const profileWarning = rulesWithMissingProfileWarning(db, config.profiles);
  if (profileWarning) app.log.warn(profileWarning);
  app.log.info(
    config.alertmanager.baseUrl !== ""
      ? `Alertmanager reconciliation enabled (${config.alertmanager.baseUrl}, every ${config.alertmanager.reconcileIntervalMs}ms)`
      : "Alertmanager reconciliation is not configured (HERMANO_ALERTMANAGER_URL unset) — resolved alerts rely solely on webhook delivery",
  );

  resumeRunningDelegations(db, config);
  const stopSweeper = startSweeper(db, config);
  const stopReconciler = startReconciler(db, config);

  await app.listen({ port: config.port, host: "0.0.0.0" });

  // Graceful shutdown (see shutdown.ts). A repeated signal while shutdown
  // is already in progress is a no-op.
  let shuttingDown = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      app.log.info(`received ${signal}, shutting down gracefully`);
      stopSweeper();
      stopReconciler();
      void shutDown(app, db).then(() => process.exit(0));
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
