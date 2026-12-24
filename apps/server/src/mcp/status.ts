import type { McpServerStatus } from "@hermano/shared";

/** How long a result is served before a new check is started. */
const RESULT_TTL_MS = 10_000;

/**
 * Checks MCP servers in the background, one check per server at a time, so that asking
 * for a status never waits: a browser only opens a few connections to Hermano, and a
 * handful of requests held up by unreachable servers would block everything else.
 */
export class McpStatusChecker {
  private readonly running = new Set<string>();
  private readonly results = new Map<string, { status: McpServerStatus; at: number }>();

  constructor(
    /** Checks one server; expected to report failures as a status rather than throw. */
    private readonly check: (serverName: string) => Promise<McpServerStatus>,
    private readonly now: () => number = Date.now,
  ) {}

  /** The result of a recent check, or "checking" while one runs; starts one if there is neither. */
  get(serverName: string): McpServerStatus {
    const result = this.results.get(serverName);
    if (!this.running.has(serverName) && result && this.now() - result.at < RESULT_TTL_MS) return result.status;
    return this.start(serverName);
  }

  /** Starts a new check, unless one is running already. */
  start(serverName: string): McpServerStatus {
    if (!this.running.has(serverName)) {
      this.running.add(serverName);
      void this.check(serverName)
        .catch((err: unknown): McpServerStatus => ({ status: "unreachable", error: err instanceof Error ? err.message : String(err) }))
        .then((status) => {
          this.results.set(serverName, { status, at: this.now() });
          this.running.delete(serverName);
        });
    }
    return { status: "checking" };
  }
}
