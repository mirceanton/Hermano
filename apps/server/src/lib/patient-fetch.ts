import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";

const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

/**
 * A `fetch` that waits for as long as the response takes: a model may think, and a tool may
 * run, for longer than the 5 minutes Node's fetch allows. The caller's signal is what bounds
 * it. The package's own fetch is used because a dispatcher only reliably works with the undici version it is from.
 */
export const patientFetch = (async (input: string | URL, init?: RequestInit) =>
  undiciFetch(input, { ...(init as UndiciRequestInit | undefined), dispatcher })) as unknown as (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
