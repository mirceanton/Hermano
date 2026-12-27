import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { FakeMcpServerOptions } from "./fake-server.js";

export const blobSha = (text: string) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

/** What the GitHub MCP server's get_file_contents answers for a text file. */
export const fileContents = (content: string, sha = blobSha(content)): CallToolResult => ({
  content: [
    { type: "text", text: `successfully downloaded text file (SHA: ${sha})` },
    { type: "resource", resource: { uri: "repo://file", mimeType: "text/plain; charset=utf-8", text: content } },
  ],
});

const failure = (message: string): CallToolResult => ({ content: [{ type: "text", text: message }], isError: true });
export const COMMIT = "c".repeat(40);

/** The two tools for files of the GitHub MCP server, as they behave behind a gateway that prefixes their names. */
export class FakeGitHub {
  /** By `owner/repo/branch:path`. */
  readonly files = new Map<string, string>();
  /** Replaces the answer to a call. */
  override: ((name: string, args: Record<string, unknown>, signal: AbortSignal) => CallToolResult | undefined | Promise<CallToolResult | undefined>) | undefined;

  readonly options: FakeMcpServerOptions = {
    tools: ["github_get_file_contents", "github_create_or_update_file"].map((name) => ({ name, inputSchema: { type: "object" } })),
    onCall: async (name, args, signal) => (await this.override?.(name, args, signal)) ?? this.answer(name, args as Record<string, string>),
  };

  private answer(name: string, { owner, repo, path, ref, branch = ref!.replace("refs/heads/", ""), content, sha }: Record<string, string>): CallToolResult {
    const key = `${owner}/${repo}/${branch}:${path}`;
    const current = this.files.get(key);
    if (name === "github_get_file_contents") return current === undefined ? failure(`failed to get final reference for "${ref}"`) : fileContents(current);
    if (current !== undefined && blobSha(current) !== sha) return failure(`SHA mismatch: provided SHA ${sha} is stale`);
    this.files.set(key, content!);
    return { content: [{ type: "text", text: JSON.stringify({ content: { path }, commit: { sha: COMMIT } }) }] };
  }
}
