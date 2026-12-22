import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** A token endpoint that issues numbered tokens and records the requests it got. */
export class FakeTokenEndpoint {
  expiresIn: number | undefined = 3600;
  /** Respond with this status and JSON body instead of issuing a token. */
  failure: { status: number; body: unknown } | undefined;
  delayMs = 0;
  readonly requests: { form: URLSearchParams; headers: IncomingMessage["headers"] }[] = [];
  readonly issued: string[] = [];
  private server: Server | undefined;
  private counter = 0;
  url = "";

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        this.requests.push({ form: new URLSearchParams(raw), headers: req.headers });
        setTimeout(() => {
          res.setHeader("content-type", "application/json");
          if (this.failure) {
            res.statusCode = this.failure.status;
            res.end(JSON.stringify(this.failure.body));
            return;
          }
          const token = `token-${++this.counter}`;
          this.issued.push(token);
          res.end(JSON.stringify({ access_token: token, token_type: "Bearer", ...(this.expiresIn !== undefined && { expires_in: this.expiresIn }) }));
        }, this.delayMs);
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/realms/test/token`;
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }
}
