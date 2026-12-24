import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";

/** What the fake answers one request with. */
export interface ScriptedTurn {
  content?: string | null;
  /** Extra fields of the message, e.g. `reasoning_content`. */
  extra?: Record<string, unknown>;
  /** `args` is sent as JSON, or as it is when it's a string. */
  calls?: { name: string; args?: unknown; id?: string }[];
  /** The usage to report as is, or null to report none. By default 10 input and 5 output tokens. */
  usage?: unknown;
  /** Answer with this status and body instead of a turn. */
  failure?: { status: number; body: unknown; headers?: Record<string, string> };
  /** Close the connection instead of answering, or after the first part of the answer. */
  drop?: "before" | "during";
  /** Never answer. */
  hang?: boolean;
}

/** An OpenAI-compatible Chat Completions endpoint that plays back a script, one turn per request, and records the requests. */
export class FakeLlm {
  readonly requests: { headers: IncomingHttpHeaders; body: ChatCompletionCreateParamsNonStreaming }[] = [];
  /** Requests the client gave up on before they were answered. */
  aborted = 0;
  private server: Server | undefined;
  private callCounter = 0;
  baseUrl = "";

  /** A turn can be a function, run when its request arrives. */
  constructor(private readonly script: (ScriptedTurn | (() => ScriptedTurn | Promise<ScriptedTurn>))[]) {}

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      res.on("close", () => {
        if (!res.writableEnded) this.aborted++;
      });
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", async () => {
        const next = this.script[this.requests.length];
        this.requests.push({ headers: req.headers, body: JSON.parse(raw) as ChatCompletionCreateParamsNonStreaming });
        const turn = (typeof next === "function" ? await next() : next) ?? { failure: { status: 400, body: { error: { message: "the script has no more turns" } } } };
        if (turn.hang) return;
        if (turn.drop === "before") return void req.socket.destroy();
        res.writeHead(turn.failure?.status ?? 200, { "content-type": "application/json", ...turn.failure?.headers });
        if (turn.drop === "during") return void res.write('{"id":', () => req.socket.destroy());
        res.end(JSON.stringify(turn.failure ? turn.failure.body : this.completion(turn)));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  private completion({ content = null, extra, calls, usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }: ScriptedTurn) {
    const toolCalls = calls?.map(({ name, args = {}, id = `call-${++this.callCounter}` }) => ({
      id,
      type: "function",
      function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
    }));
    return {
      id: "completion",
      object: "chat.completion",
      created: 0,
      model: "fake",
      choices: [{ index: 0, finish_reason: toolCalls ? "tool_calls" : "stop", message: { role: "assistant", content, refusal: null, ...extra, ...(toolCalls && { tool_calls: toolCalls }) } }],
      ...(usage !== null && { usage }),
    };
  }
}
