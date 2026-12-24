import { buildApp } from "./api/app.js";
import { rulesWithoutAgentWarning, syncEnvAgent } from "./agents/queries.js";
import { initOidcClient } from "./auth/oidc.js";
import { loadConfig, type Config } from "./config.js";
import { createDbClient } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { suspendRuns } from "./delegate/builtin.js";
import { resumeRunningDelegations, startSweeper } from "./delegate/delegate.js";
import { defaultProfileName } from "./profiles/config.js";
import { startReconciler } from "./reconcile/reconcile.js";
import { rulesWithMissingProfileWarning } from "./rules/queries.js";
import { effectiveOidcConfig } from "./settings/effective.js";
import { ensureSessionSecret, getSettingsRow } from "./settings/queries.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDbClient(config.databasePath);
  runMigrations(db);
  syncEnvAgent(db, config.envAgent);

  // Merge the Settings page's DB-persisted OIDC config (if any) into the
  // env-only config loadConfig() returned — env still always wins (see
  // EnvLocks). This is a boot-time-only merge: OIDC config saved via the
  // Settings page takes effect on the *next* restart, same as editing an
  // env var would, since the cookie secret and OIDC discovery below are
  // themselves fixed for the life of this process.
  const settings = getSettingsRow(db);
  const runtimeConfig: Config = {
    ...config,
    oidc: effectiveOidcConfig(config, settings),
    sessionSecret: config.sessionSecret ?? ensureSessionSecret(db),
  };

  // Built before OIDC discovery below so a boot-time discovery failure
  // (see initOidcClient) still leaves a working app.log to report through
  // and, more importantly, a server that comes up regardless — discovery
  // failing must never take alert ingestion and the dashboard down with it.
  const app = buildApp(db, runtimeConfig);

  const oidcReady = runtimeConfig.oidc ? await initOidcClient(runtimeConfig.oidc, app.log) : false;
  app.log.info(
    !runtimeConfig.oidc
      ? "single-user mode (no OIDC configured)"
      : oidcReady
        ? `OIDC auth enabled (issuer: ${runtimeConfig.oidc.issuerUrl})`
        : `OIDC auth configured (issuer: ${runtimeConfig.oidc.issuerUrl}) but discovery did not complete — login is unavailable until the next restart`,
  );
  app.log.info(
    config.envAgent
      ? `default (env) agent enabled (agent card: ${config.envAgent.cardUrl})`
      : "no agent defined via environment (HERMANO_AGENT_URL unset) — manage agents on the Settings page",
  );
  app.log.info(
    config.profiles
      ? `config file loaded: ${config.profiles.profiles.size} profile(s), ${config.profiles.mcpServers.size} MCP server(s), ${config.profiles.llms.size} LLM connection(s)`
      : "no config file (HERMANO_CONFIG_FILE unset) — no profiles are defined",
  );
  const agentWarning = rulesWithoutAgentWarning(db, defaultProfileName(config.profiles));
  if (agentWarning) app.log.warn(agentWarning);
  const profileWarning = rulesWithMissingProfileWarning(db, new Set(config.profiles?.profiles.keys()));
  if (profileWarning) app.log.warn(profileWarning);
  app.log.info(
    config.alertmanager.baseUrl !== ""
      ? `Alertmanager reconciliation enabled (${config.alertmanager.baseUrl}, every ${config.alertmanager.reconcileIntervalMs}ms)`
      : "Alertmanager reconciliation is not configured (HERMANO_ALERTMANAGER_URL unset) — resolved alerts rely solely on webhook delivery",
  );

  resumeRunningDelegations(db, runtimeConfig);
  const stopSweeper = startSweeper(db, runtimeConfig);
  const stopReconciler = startReconciler(db, runtimeConfig);
  app.addHook("onClose", async () => {
    stopSweeper();
    stopReconciler();
    await suspendRuns();
  });

  await app.listen({ port: config.port, host: "0.0.0.0" });

  // Graceful shutdown: stop accepting new connections and run onClose hooks
  // (including the sweeper above) before exiting. Runs of the built-in agent
  // are stopped there without an outcome, for the next boot to resume. In-flight dispatchOne
  // workers (see delegate.ts) are not awaited here — they poll an A2A task
  // to completion with no cancellation hook, so waiting on them would need
  // its own bounded grace period; the next boot re-attaches to their tasks. A repeated
  // signal while shutdown is already in progress is a no-op.
  let shuttingDown = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      app.log.info(`received ${signal}, shutting down gracefully`);
      app.close().then(() => process.exit(0));
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
