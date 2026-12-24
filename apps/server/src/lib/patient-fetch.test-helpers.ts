import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent } from "undici";
import { expect } from "vitest";

/** Where undici, both Node's own copy and the package, keeps the dispatcher that `fetch` uses by default. */
const GLOBAL_DISPATCHERS = [Symbol.for("undici.globalDispatcher.1"), Symbol.for("undici.globalDispatcher.2")];

/**
 * Runs `fn` while a default `fetch` gives up on a response after 20 ms, standing in for its normal 5 minutes.
 * Checks first that it really does, so that a pass means `fn` isn't subject to that limit.
 */
export async function withImpatientFetch(fn: () => Promise<void>): Promise<void> {
  const globals = globalThis as Record<symbol, unknown>;
  const agent = new Agent({ headersTimeout: 20, bodyTimeout: 20 });
  const saved = GLOBAL_DISPATCHERS.map((key) => [key, globals[key]] as const);
  for (const key of GLOBAL_DISPATCHERS) globals[key] = agent;
  const silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  try {
    await expect(fetch(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`)).rejects.toMatchObject({ cause: { code: "UND_ERR_HEADERS_TIMEOUT" } });
    await fn();
  } finally {
    for (const [key, dispatcher] of saved) globals[key] = dispatcher;
    silent.closeAllConnections();
    await new Promise((resolve) => silent.close(resolve));
    await agent.close();
  }
}
