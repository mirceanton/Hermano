import { createHash } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { backoffDelay, sleep } from "../lib/backoff.js";
import { connectMcpServer, McpServerError, type McpConnection } from "../mcp/client.js";
import type { ArgumentRule, FileEditTools, ProfileConfig, ProfilesConfig, ToolSetting } from "../profiles/config.js";
import { argumentRefusal, callPolicy, editSetting, isUsable, toolSetting } from "../profiles/policy.js";
import { commitOf, editDefinition, editedFile, editResult, editToolName, knownWriteArguments, parseFileEdit, readArguments, type FileEdit } from "./edit.js";

/** Bounds connecting to an MCP server. Different ones are connected to at the same time. */
const CONNECT_TIMEOUT_MS = 15_000;
/** The longest pause between attempts of a run that waits for its servers. */
const MAX_CONNECT_DELAY_MS = 15_000;
/** How long a run that continues waits for the rest of its servers once one is reachable. After a reboot, some take longer to start than others. */
const STRAGGLER_GRACE_MS = 60_000;
/** What is left for the last attempt within that time. A server that is up needs a moment to connect to, too. */
const LAST_ATTEMPT_MS = 5_000;
/** How long a server that couldn't be reached is left alone before a call of one of its tools tries again. */
const RETRY_FOR_CALL_MS = 10_000;
/** The same for the attempts that are made in the background, whether or not anything needs the server. */
const RETRY_IN_BACKGROUND_MS = 30_000;
/** The longest tool name Chat Completions accepts. */
const MAX_NAME_LENGTH = 64;

/**
 * The name a tool is offered under: `server__tool`. A name that can't be sent
 * like that, or could also belong to another server's tool, gets a hash. It
 * depends on nothing but the two names, so a call means the same tool
 * whenever, and next to whatever other tools, it is looked up.
 */
export function offeredToolName(server: string, tool: string): string {
  const plain = `${server}__${tool}`;
  const ambiguous = server.includes("__") || server.endsWith("_");
  if (!ambiguous && plain.length <= MAX_NAME_LENGTH && /^[A-Za-z0-9_-]+$/.test(plain)) return plain;
  const hash = createHash("sha256").update(JSON.stringify([server, tool])).digest("hex").slice(0, 8);
  return `${plain.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX_NAME_LENGTH - hash.length - 1)}_${hash}`;
}

/** What may be done with a tool call right now. A refusal is worded for the model; a call that needs approval must not be made without one. `call` passes on the arguments that were checked. */
export type ToolAccess = { refused: string } | { needsApproval: boolean; call: (signal: AbortSignal) => Promise<string> };

/** Whether an MCP server of the profile is reachable: `error` is why the last attempt to connect to it failed, null unless it did. */
export interface ServerStatus {
  name: string;
  error: string | null;
}

export interface ConnectOptions {
  /**
   * For a run that has something to lose: keeps trying until a server is reachable, and gives the others some time too.
   * Otherwise each server gets one attempt, and it is an error if all of them fail.
   */
  patient: boolean;
  /** Servers the run already does without, which it doesn't wait for. */
  missing?: string[];
  /** Called after every round of attempts when another one follows, with how long it has been trying. */
  onWaiting?: (servers: ServerStatus[], waitedMs: number) => void;
}

interface Server {
  name: string;
  /** Null while it isn't connected. */
  connection: McpConnection | null;
  /** As of the last time it was connected. */
  tools: Tool[];
  error: string | null;
  /** The attempt to connect in progress. */
  attempt: Promise<void> | null;
  /** When the last attempt ended. */
  attemptedAt: number;
}

/** A server with the tools of it that files are edited with. */
interface Editor {
  server: Server;
  tools: FileEditTools;
}

const hasEditTools = ({ server, tools }: Editor) => [tools.read, tools.write].every((name) => server.tools.some((tool) => tool.name === name));

const NOT_ALLOWED = "this tool is not allowed by policy; it was not called";
export const INVALID_ARGUMENTS = "the arguments are not a valid JSON object";

export function describeUnreachable(servers: ServerStatus[]): string {
  return servers.flatMap(({ name, error }) => (error === null ? [] : [`MCP server "${name}" is unreachable: ${error}`])).join("; ");
}

/** The MCP tools of one run: which ones the model is offered, and the only way to call them. Servers that are or become unreachable are connected to again when they are back. */
export class RunTools {
  /** In the profile's order, so the tools are offered in the same order every time. */
  private readonly servers: Server[];
  private readonly closing = new AbortController();
  /** Aborts when the run stops or no longer needs the servers. */
  private readonly signal: AbortSignal;

  private constructor(
    private readonly config: ProfilesConfig,
    private readonly profile: ProfileConfig,
    signal: AbortSignal,
  ) {
    this.signal = AbortSignal.any([signal, this.closing.signal]);
    this.servers = [...profile.mcpServers.keys()].map((name) => ({ name, connection: null, tools: [], error: null, attempt: null, attemptedAt: 0 }));
  }

  /** Connects to the MCP servers of the profile. Throws an McpServerError naming them if none is reachable, or the signal's reason when that aborts. */
  static async connect(config: ProfilesConfig, profile: ProfileConfig, signal: AbortSignal, options: ConnectOptions): Promise<RunTools> {
    const tools = new RunTools(config, profile, signal);
    try {
      await tools.connectAll(options);
    } catch (err) {
      void tools.close();
      throw err;
    }
    return tools;
  }

  private async connectAll({ patient, missing = [], onWaiting }: ConnectOptions): Promise<void> {
    const since = Date.now();
    for (let attempt = 1; ; attempt++) {
      // Those that come back together with the first one, however late, get a chance to connect as well.
      const graceEnd = this.servers.some((server) => server.connection) ? since + STRAGGLER_GRACE_MS : Math.max(since + STRAGGLER_GRACE_MS, Date.now() + LAST_ATTEMPT_MS);
      await this.connectToMissing(patient ? graceEnd : Infinity);
      this.signal.throwIfAborted();
      const unreachable = this.servers.filter((server) => !server.connection);
      if (unreachable.length === 0) return;
      const waited = Date.now() - since;
      const noneReachable = unreachable.length === this.servers.length;
      if (!noneReachable && (!patient || waited >= STRAGGLER_GRACE_MS || unreachable.every(({ name }) => missing.includes(name)))) return;
      if (!patient) throw new McpServerError(describeUnreachable(this.status()));
      onWaiting?.(this.status(), waited);
      const delay = backoffDelay(attempt, MAX_CONNECT_DELAY_MS);
      const left = STRAGGLER_GRACE_MS - waited;
      const untilLastAttempt = left - LAST_ATTEMPT_MS;
      await sleep(noneReachable ? delay : untilLastAttempt > 0 ? Math.min(delay, untilLastAttempt) : left, this.signal);
    }
  }

  /** Makes one attempt to connect to every server that isn't connected. After `graceEnd` it doesn't wait for the rest of them once any server is connected. */
  private async connectToMissing(graceEnd: number): Promise<void> {
    const attempts = this.servers.filter((server) => !server.connection).map((server) => this.connectTo(server));
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      let late = false;
      const check = () => {
        if (late && this.servers.some((server) => server.connection)) resolve();
      };
      const onGraceEnd = () => {
        late = true;
        check();
      };
      if (graceEnd !== Infinity) timer = setTimeout(onGraceEnd, Math.max(graceEnd - Date.now(), 0));
      for (const attempt of attempts) void attempt.then(check);
      void Promise.all(attempts).then(() => resolve());
    });
    clearTimeout(timer);
  }

  /** Makes one attempt to connect to a server, or joins the one in progress. Never throws: the result is in `server`. */
  private connectTo(server: Server): Promise<void> {
    const { redact, redactName } = this.config;
    server.attempt ??= connectMcpServer(this.config.mcpServers.get(server.name)!, { timeoutMs: CONNECT_TIMEOUT_MS, redact, redactName, signal: this.signal })
      .then(
        (connection) => {
          if (this.signal.aborted) return void connection.close();
          Object.assign(server, { connection, tools: connection.tools, error: null });
        },
        (err: unknown) => {
          server.error = err instanceof McpServerError ? err.message : "unexpected error";
        },
      )
      .finally(() => {
        server.attempt = null;
        server.attemptedAt = Date.now();
      });
    return server.attempt;
  }

  status(): ServerStatus[] {
    return this.servers.map(({ name, connection, error }) => ({ name, error: connection ? null : error }));
  }

  /**
   * Tries to connect again to the servers that aren't connected. It only waits for those whose
   * connection was lost since the last attempt, to know whether they are still there.
   */
  async refresh(): Promise<void> {
    const lost = this.servers.filter((server) => !server.connection && server.error === null);
    for (const server of this.servers) {
      if (!server.connection && server.error !== null && Date.now() - server.attemptedAt >= RETRY_IN_BACKGROUND_MS) void this.connectTo(server);
    }
    await Promise.all(lost.map((server) => this.connectTo(server)));
    this.signal.throwIfAborted();
  }

  /** Connects again to the servers that calls of these tools go to, where necessary. Must come before access(), which only knows the tools of servers that were reachable. */
  async reach(names: string[]): Promise<void> {
    const servers = names.flatMap((name) => {
      const editor = this.findEditor(name);
      if (editor) return isUsable(this.editSetting(editor)) ? [editor.server] : [];
      const found = this.find(name);
      return found && isUsable(this.setting(found)) ? [found.server] : [];
    });
    await Promise.all([...new Set(servers)].map((server) => this.reconnect(server)));
    this.signal.throwIfAborted();
  }

  private async reconnect(server: Server): Promise<void> {
    if (server.connection) return;
    if (server.attempt || server.error === null || Date.now() - server.attemptedAt >= RETRY_FOR_CALL_MS) await this.connectTo(server);
  }

  /** The tool with the name the model used. That of a server that isn't connected may not exist: it is assumed to if the name says that it belongs to the server. */
  private find(name: string): { server: Server; toolName: string } | null {
    for (const server of this.servers) {
      const tool = server.tools.find((candidate) => offeredToolName(server.name, candidate.name) === name);
      if (tool) return { server, toolName: tool.name };
    }
    for (const server of this.servers.filter(({ connection }) => !connection)) {
      const known = Object.keys(this.profile.mcpServers.get(server.name) ?? {}).find((toolName) => offeredToolName(server.name, toolName) === name);
      const prefix = `${server.name}__`.replace(/[^A-Za-z0-9_-]/g, "_");
      if (known !== undefined || name.startsWith(prefix)) return { server, toolName: known ?? name.slice(prefix.length) };
    }
    return null;
  }

  /** The server that a name of Hermano's own tool for exact edits of files belongs to. Connected ones must have the tools it needs. */
  private findEditor(name: string): Editor | null {
    const server = this.servers.find((candidate) => editToolName(candidate.name) === name);
    const editor = server && this.editor(server);
    return editor && (!server.connection || hasEditTools(editor)) ? editor : null;
  }

  private editor(server: Server): Editor | null {
    const tools = this.config.mcpServers.get(server.name)!.fileEdits;
    return tools ? { server, tools } : null;
  }

  private editSetting({ server, tools }: Editor): ToolSetting {
    return editSetting(this.profile, server.name, tools);
  }

  private setting({ server, toolName }: { server: Server; toolName: string }): ToolSetting {
    return toolSetting(this.profile, server.name, toolName);
  }

  /** The tools to offer the model: all but those it could never use. */
  definitions(): ChatCompletionFunctionTool[] {
    return this.servers.flatMap((server) => {
      const editor = this.editor(server);
      const tools = server.tools
        .filter((tool) => isUsable(this.setting({ server, toolName: tool.name })))
        .map((tool) => ({
          type: "function" as const,
          function: { name: offeredToolName(server.name, tool.name), ...(tool.description && { description: tool.description }), parameters: tool.inputSchema },
        }));
      return editor && hasEditTools(editor) && isUsable(this.editSetting(editor)) ? [...tools, editDefinition(server.name)] : tools;
    });
  }

  /**
   * Looks a tool up under the name the model used, applying the policy to a call with these arguments,
   * null if they aren't valid. Whatever the model was offered, this is where the policy is enforced.
   */
  access(name: string, args: Record<string, unknown> | null): ToolAccess {
    const editor = this.findEditor(name);
    if (editor) return this.accessEdit(name, editor, args);
    const found = this.find(name);
    if (!found) return { refused: `there is no tool named "${name}"` };
    const setting = this.setting(found);
    if (!isUsable(setting)) return { refused: NOT_ALLOWED };
    if (!args) return { refused: INVALID_ARGUMENTS };
    const policy = callPolicy(setting, args);
    if (policy === "deny") return { refused: argumentRefusal(setting as ArgumentRule[]) };
    if (!found.server.connection) return { refused: this.notCalled(found.server) };
    return { needsApproval: policy !== "allow", call: (signal) => this.call(name, found.server, args, signal, (connection) => connection.callTool(found.toolName, args, signal)) };
  }

  /**
   * access() for an edit. It is a call of the tool that writes the file, so the policy decides about the arguments of
   * that call, and those of the call that reads the file first. The strictest of the two applies.
   */
  private accessEdit(name: string, editor: Editor, args: Record<string, unknown> | null): ToolAccess {
    const setting = this.editSetting(editor);
    if (!isUsable(setting)) return { refused: NOT_ALLOWED };
    if (!args) return { refused: INVALID_ARGUMENTS };
    const parsed = parseFileEdit(args);
    if ("error" in parsed) return { refused: parsed.error };
    const policy = callPolicy(setting, knownWriteArguments(parsed.edit));
    if (policy === "deny") return { refused: argumentRefusal(setting as ArgumentRule[]) };
    const readSetting = toolSetting(this.profile, editor.server.name, editor.tools.read);
    const readPolicy = callPolicy(readSetting, readArguments(parsed.edit));
    if (readPolicy === "deny") return { refused: `the file has to be read first, with ${JSON.stringify(readArguments(parsed.edit))}: ${argumentRefusal(readSetting as ArgumentRule[])}` };
    if (!editor.server.connection) return { refused: this.notCalled(editor.server) };
    return { needsApproval: policy === "ask" || readPolicy === "ask", call: (signal) => this.edit(name, editor, parsed.edit, args, signal) };
  }

  /** Reads a file, edits it and writes it back, if nothing speaks against any of it. Besides that server, only the lines around the changes go anywhere: into the result. */
  private async edit(name: string, editor: Editor, edit: FileEdit, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const { server, tools } = editor;
    const failed = (what: string) => (err: unknown) => {
      throw err instanceof McpServerError ? new McpServerError(`${what}: ${err.message}`) : err;
    };
    const file = await this.call(name, server, args, signal, async (connection) => {
      const result = editedFile(await connection.readContent(tools.read, readArguments(edit), signal), edit, connection.clean);
      if ("error" in result) throw new McpServerError(result.error);
      return result;
    }).catch(failed("nothing was written"));
    const writeArguments = { ...knownWriteArguments(edit), content: file.after, sha: file.sha };
    // Decided already, but only now with everything that is sent.
    if (callPolicy(this.editSetting(editor), writeArguments) === "deny") throw new McpServerError(NOT_ALLOWED);
    const answer = await this.call(name, server, args, signal, (connection) => connection.callTool(tools.write, writeArguments, signal)).catch(failed("writing the file failed"));
    return editResult(edit, file, commitOf(answer));
  }

  /** Makes a call for the tool with this name, a second time only if it certainly didn't reach the server the first time. */
  private async call<T>(name: string, server: Server, args: Record<string, unknown>, signal: AbortSignal, make: (connection: McpConnection) => Promise<T>): Promise<T> {
    try {
      return await this.send(server, make);
    } catch (err) {
      if (!(err instanceof McpServerError && err.notSent)) throw err;
    }
    await this.reconnect(server);
    signal.throwIfAborted();
    // What the server offers may have changed.
    const access = this.access(name, args);
    if ("refused" in access) throw new McpServerError(access.refused);
    try {
      return await this.send(server, make);
    } catch (err) {
      throw err instanceof McpServerError && err.notSent ? new McpServerError(this.notCalled(server, err.message)) : err;
    }
  }

  private async send<T>(server: Server, make: (connection: McpConnection) => Promise<T>): Promise<T> {
    const connection = server.connection!;
    try {
      return await make(connection);
    } catch (err) {
      if (err instanceof McpServerError && err.connectionLost) {
        server.connection = null;
        void connection.close();
      }
      throw err;
    }
  }

  private notCalled(server: Server, error = server.error): string {
    return `MCP server "${server.name}" is unreachable, so this call was not made${error === null ? "" : `: ${error}`}. Hermano keeps trying to reach it; continue without it if you can`;
  }

  async close(): Promise<void> {
    this.closing.abort();
    await Promise.all(this.servers.map((server) => server.connection?.close()));
  }
}
