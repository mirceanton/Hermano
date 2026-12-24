import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ChatCompletionCreateParams } from "openai/resources/chat/completions";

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
  /** Answer in one piece even if a stream is asked for. */
  whole?: boolean;
  /** Send exactly these chunks when a stream is asked for, each once the ones before have resolved. */
  chunks?: unknown[];
}

/** An OpenAI-compatible Chat Completions endpoint that plays back a script, one turn per request, and records the requests. */
export class FakeLlm {
  readonly requests: { headers: IncomingHttpHeaders; body: ChatCompletionCreateParams }[] = [];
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
        this.requests.push({ headers: req.headers, body: JSON.parse(raw) as ChatCompletionCreateParams });
        const turn = (typeof next === "function" ? await next() : next) ?? { failure: { status: 400, body: { error: { message: "the script has no more turns" } } } };
        if (turn.hang) return;
        if (turn.drop === "before") return void req.socket.destroy();
        if (this.requests.at(-1)!.body.stream && !turn.failure && !turn.whole) return void (await this.stream(res, turn));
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

  private async stream(res: ServerResponse, turn: ScriptedTurn): Promise<void> {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (chunk: unknown) => void res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    if (turn.drop === "during") {
      send({ choices: [{ index: 0, delta: { role: "assistant", content: "Let me" } }] });
      return void res.write("data: {", () => res.destroy());
    }
    for (const chunk of turn.chunks ?? this.chunks(turn)) {
      const ready = await chunk;
      if (ready !== undefined) send(ready);
    }
    res.end("data: [DONE]\n\n");
  }

  /** A turn in pieces: every text is cut in two. */
  private chunks(turn: ScriptedTurn): unknown[] {
    const { choices, usage } = this.completion(turn);
    const { message, finish_reason } = choices[0]!;
    const { tool_calls, content, ...rest } = message as Record<string, unknown> & { tool_calls?: { id: string; function?: { name: string; arguments: string } }[] };
    const halves = (value: string) => [value.slice(0, value.length / 2), value.slice(value.length / 2)];
    const deltas: unknown[] = [{ ...rest, content: "" }];
    if (typeof content === "string") deltas.push(...halves(content).map((half) => ({ content: half })));
    if (turn.calls) {
      for (const [index, { function: fn, ...call }] of tool_calls!.entries()) {
        const [first, second] = halves(fn!.arguments);
        deltas.push({ tool_calls: [{ index, ...call, function: { name: fn!.name, arguments: first } }] }, { tool_calls: [{ index, function: { arguments: second } }] });
      }
    } else if (tool_calls) deltas.push({ tool_calls });
    return [
      ...deltas.map((delta) => ({ choices: [{ index: 0, delta, finish_reason: null }] })),
      { choices: [{ index: 0, delta: {}, finish_reason }] },
      ...(usage !== undefined ? [{ choices: [], usage }] : []),
    ];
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
