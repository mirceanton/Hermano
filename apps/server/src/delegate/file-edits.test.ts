import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { COMMIT, blobSha, FakeGitHub, fileContents } from "../mcp/fake-github.js";
import { UNKNOWN_RESULT } from "../run/prompt.js";
import type { ScriptedTurn } from "../run/fake-llm.js";
import { partsOf, report, running, setup, startLlm, startMcp, toolResults, type SetupOptions } from "./builtin.test-helpers.js";
import { resumeRunningDelegations } from "./delegate.js";

const FILE = "---\r\nhost: bücher.example.com\r\nsize: 10Gi # keep\r\nlast: line";
const KEY = "me/ops/bot/fix:apps/a.yaml";
const READ = "github_get_file_contents";
const WRITE = "github_create_or_update_file";
const LOCATION = { owner: "me", repo: "ops", branch: "bot/fix", path: "apps/a.yaml", message: "Grow the volume" };
const RESIZE = [{ old_text: "size: 10Gi", new_text: "size: 20Gi $&" }];
const RESIZED = FILE.replace("10Gi", () => "20Gi $&");
const editCall = (args: object = {}) => ({ name: "edit_file_gh", args: { ...LOCATION, edits: RESIZE, ...args } });
/** The policy the feature is meant for: no whole files, but edits on some branches. */
const EDITS_ONLY = { tools: `${READ}: allow, ${WRITE}: deny`, fileEdits: '[{ when: { owner: me, repo: ops, branch: "bot/*" }, policy: allow }]' };

/** A run in which the model makes these calls in one turn and then reports. */
async function prepare(calls: ScriptedTurn["calls"], policy: { tools?: string; fileEdits?: string }, { auth = "", ...options }: Omit<SetupOptions, "servers"> & { auth?: string } = {}) {
  const github = new FakeGitHub();
  github.files.set(KEY, FILE);
  const mcp = await startMcp(github.options);
  const llm = await startLlm({ calls: calls! }, report());
  const servers = { gh: { url: mcp.url, auth: `fileEdits: { read: ${READ}, write: ${WRITE} }, ${auth}`, ...policy } };
  const s = setup(llm, { ...options, servers });
  return { ...s, github, mcp, llm, servers, results: () => toolResults(llm.requests[1]!.body.messages), called: () => mcp.calls.map(({ name }) => name) };
}
const offered = ({ llm }: Awaited<ReturnType<typeof prepare>>) => llm.requests[0]!.body.tools!.flatMap((t) => (t.type === "function" ? [t.function.name] : [])).filter((name) => name.includes("gh"));

describe("an exact edit of a file", () => {
  it("changes nothing but the given text, and passes on the SHA of what was read", async () => {
    const t = await prepare([editCall()], EDITS_ONLY, { defaultPolicy: "deny" });

    const { alertId, delegation } = await t.run();

    expect(delegation.outcome).toBe("resolved");
    expect(t.mcp.calls).toEqual([
      { name: READ, args: { owner: "me", repo: "ops", path: "apps/a.yaml", ref: "refs/heads/bot/fix" } },
      { name: WRITE, args: { ...LOCATION, content: RESIZED, sha: blobSha(FILE) } },
    ]);
    const [result] = t.results();
    expect(result).toContain(`committed to bot/fix of me/ops as ${COMMIT}`);
    expect(result).toContain("--- a/apps/a.yaml\n+++ b/apps/a.yaml\n@@ -1,4 +1,4 @@\n ---\r\n host: bücher.example.com\r\n-size: 10Gi # keep\r\n+size: 20Gi $& # keep\r\n last: line\n\\ No newline at end of file");
    const parts = await t.conversation(alertId);
    expect(partsOf(parts, "tool_call")[0]).toMatchObject({ name: "edit_file_gh", args: { ...LOCATION, edits: RESIZE } });
    expect(partsOf(parts, "tool_result")[0]).toMatchObject({ name: "edit_file_gh", result });
  });

  it("can be larger than the longest tool result", async () => {
    const t = await prepare([editCall()], EDITS_ONLY);
    const large = `${"# line\n".repeat(20_000)}${FILE}`;
    t.github.files.set(KEY, large);
    await t.run();
    expect(t.github.files.get(KEY)).toBe(large.replace("10Gi", () => "20Gi $&"));
    expect(t.results()[0]!.length).toBeLessThan(1000);
  });

  it.each<[string, object, RegExp]>([
    ["one of its texts isn't found", { edits: [...RESIZE, { old_text: "nope", new_text: "x" }] }, /nothing was written: old_text of edit 2 was not found/],
    ["a text occurs twice", { edits: [{ old_text: "l", new_text: "x" }] }, /nothing was written: old_text occurs 3 times/],
    ["the file doesn't exist", { path: "nope.yaml" }, /nothing was written: failed to get final reference/],
  ])("writes nothing if %s", async (_label, args, message) => {
    const t = await prepare([editCall(args)], EDITS_ONLY);
    await t.run();
    expect(t.results()).toEqual([expect.stringMatching(message)]);
    expect(t.called()).toEqual([READ]);
  });

  it("writes nothing if the answer isn't a complete text file", async () => {
    const t = await prepare([editCall()], EDITS_ONLY);
    t.github.override = () => fileContents(FILE.slice(0, 30), blobSha(FILE));
    await t.run();
    expect(t.results()).toEqual([expect.stringContaining("doesn't match its SHA")]);
    expect(t.called()).toEqual([READ]);
  });

  it("fails instead of overwriting a change that somebody else makes meanwhile", async () => {
    const t = await prepare([editCall()], EDITS_ONLY);
    t.github.override = (name) => void (name === WRITE && t.github.files.set(KEY, "theirs"));
    await t.run();
    expect(t.github.files.get(KEY)).toBe("theirs");
    expect(t.results()).toEqual([expect.stringMatching(/^Error: writing the file failed: SHA mismatch/)]);
  });
});

describe("the policy of file edits", () => {
  it("offers edits without the tool for whole files, which stays refused", async () => {
    const t = await prepare([{ name: `gh__${WRITE}`, args: { ...LOCATION, content: "x", sha: blobSha(FILE) } }], EDITS_ONLY);
    await t.run();
    expect(offered(t)).toEqual([`gh__${READ}`, "edit_file_gh"]);
    expect(t.results()).toEqual([expect.stringContaining("not allowed by policy")]);
    expect(t.mcp.calls).toEqual([]);
  });

  it("neither reads nor writes where the rules don't permit an edit, not even in yolo mode", async () => {
    const denied = [{ branch: "main" }, { repo: "other" }, { branch: "BOT/fix" }, { path: "../other/a.yaml" }, { Branch: "bot/x", branch: "main" }];
    const t = await prepare(denied.map(editCall), EDITS_ONLY);
    t.addRule({ yolo: true });
    await t.finished(await t.fire());
    expect(t.mcp.calls).toEqual([]);
    expect(t.results()).toHaveLength(denied.length);
    expect(t.results()[0]).toMatch(/refused by policy because of its arguments[^]*branch = "bot\/\*": allowed/);
  });

  it.each([
    ["the write tool is denied", { tools: `${WRITE}: deny` }],
    ["the write tool falls under a default of deny", { tools: `${READ}: allow` }, "deny"],
    ["edits are denied, whatever the write tool", { tools: `${WRITE}: allow`, fileEdits: "deny" }],
    ["the file can't be read", { tools: `${READ}: deny`, fileEdits: "allow" }],
    ["a rule of the write tool is about the content", { tools: `${WRITE}: [{ when: { content: "*secret*" }, policy: deny }, { when: { repo: ops }, policy: allow }]` }],
  ])("doesn't offer or make edits if %s", async (_label, policy, defaultPolicy = "allow") => {
    const t = await prepare([editCall()], policy, { defaultPolicy });
    await t.run();
    expect(offered(t)).not.toContain("edit_file_gh");
    expect(t.results()).toEqual([expect.stringContaining("not allowed by policy")]);
    expect(t.mcp.calls).toEqual([]);
  });

  it("is that of the write tool, on the arguments that are sent, if the profile has none for edits", async () => {
    const t = await prepare([editCall(), editCall({ message: "chore: x" }), editCall({ path: "b.yaml", message: "chore: x" })], { tools: `${WRITE}: [{ when: { path: "apps/*", message: "chore: *" }, policy: allow }]` });
    await t.run();
    expect(t.called()).toEqual([READ, WRITE]);
    expect(t.results().map((result) => result.startsWith("Error: this call was refused"))).toEqual([true, false, true]);
  });

  it("includes the rules of the read tool, about the arguments it is called with", async () => {
    const t = await prepare([editCall({ branch: "main" }), editCall()], { tools: `${READ}: [{ when: { ref: "refs/heads/bot/*" }, policy: allow }]`, fileEdits: "allow" });
    await t.run();
    expect(t.results()[0]).toMatch(/file has to be read first.*refs\/heads\/main.*refused by policy/);
    expect(t.called()).toEqual([READ, WRITE]);
  });

  it("doesn't matter for a server without the tools, or one that edits aren't turned on for", async () => {
    const t = await prepare([editCall()], {}, { auth: "" });
    const mcp = await startMcp({ tools: [{ name: READ, inputSchema: { type: "object" } }] });
    const llm = await startLlm({ calls: [editCall(), { ...editCall(), name: "edit_file_off" }] }, report());
    const s = setup(llm, { servers: { gh: { ...t.servers.gh, url: mcp.url }, off: { url: t.mcp.url } } });
    await s.run();
    expect(toolResults(llm.requests[1]!.body.messages)).toEqual([expect.stringContaining("there is no tool named"), expect.stringContaining("there is no tool named")]);
    expect(offered({ ...t, llm })).toEqual([`gh__${READ}`]);
  });
});

describe("the approval of a file edit", () => {
  const ASK = { tools: `${READ}: allow, ${WRITE}: ask` };

  it.each([
    ["the policy for edits", ASK],
    ["that of reading", { tools: `${READ}: ask`, fileEdits: "allow" }],
  ])("is needed by %s, shows the exact edits, and comes before anything is read", async (_label, policy) => {
    const t = await prepare([editCall()], policy);
    t.addRule();
    const alertId = await t.fire();
    await t.awaitingInput(alertId);
    expect(t.mcp.calls).toEqual([]);
    const [request] = await t.requested(alertId);
    expect(request).toMatchObject({ name: "edit_file_gh", args: { ...LOCATION, edits: RESIZE } });

    await t.decide(alertId, [{ id: request!.id, approved: true }]);

    await t.finished(alertId);
    expect(t.github.files.get(KEY)).toBe(RESIZED);
  });

  it("can be refused", async () => {
    const t = await prepare([editCall()], ASK);
    t.addRule();
    const alertId = await t.fire();
    await t.awaitingInput(alertId);
    await t.decide(alertId, [{ id: (await t.requested(alertId))[0]!.id, approved: false, reason: "too large" }]);
    await t.finished(alertId);
    expect(t.mcp.calls).toEqual([]);
    expect(t.results()).toEqual([expect.stringContaining("Reason: too large")]);
  });

  it("isn't asked for an edit that isn't valid or permitted", async () => {
    const t = await prepare([editCall({ edits: [] }), editCall({ edits: [{ old_text: "", new_text: "x" }] }), editCall({ branch: "main" })], { fileEdits: '[{ when: { branch: "bot/*" }, policy: ask }]' });
    expect((await t.run()).delegation.outcome).toBe("resolved");
    expect(t.mcp.calls).toEqual([]);
  });

  it("is given by yolo mode", async () => {
    const t = await prepare([editCall()], ASK);
    t.addRule({ yolo: true });
    const alertId = await t.fire();
    await t.finished(alertId);
    expect(t.github.files.get(KEY)).toBe(RESIZED);
    expect(await t.decisions(alertId)).toHaveLength(1);
  });

  it("doesn't count if the policy changed since", async () => {
    const t = await prepare([editCall()], ASK);
    t.addRule();
    const alertId = await t.fire();
    await t.awaitingInput(alertId);
    t.config.profiles!.profiles.get("sre")!.mcpServers.get("gh")![WRITE] = [{ when: { branch: "main" }, shownWhen: { branch: "main" }, policy: "allow" }];
    await t.decide(alertId, [{ id: (await t.requested(alertId))[0]!.id, approved: true }]);
    await t.finished(alertId);
    expect(t.mcp.calls).toEqual([]);
    expect(t.results()).toEqual([expect.stringContaining("because of its arguments")]);
  });
});

describe("Hermano's credentials", () => {
  it("are neither written to a file nor revealed or altered in one that has them", async () => {
    const t = await prepare([editCall({ edits: [{ old_text: "10Gi", new_text: "llm-secret" }] }), editCall({ path: "apps/b.yaml", edits: [{ old_text: "llm-s", new_text: "llm- s" }] })], EDITS_ONLY);
    const file = "key: llm-secret\n";
    t.github.files.set(KEY.replace("a.yaml", "b.yaml"), file);

    const { alertId } = await t.run();

    expect(t.called()).toEqual([READ]);
    expect(t.github.files.get(KEY.replace("a.yaml", "b.yaml"))).toBe(file);
    expect(t.results()).toEqual([expect.stringContaining("must not be passed to tools"), expect.stringContaining("the file contains one of Hermano's own credentials")]);
    expect(JSON.stringify(await t.conversation(alertId))).not.toContain("llm-secret");
  });
});

describe("a file edit that is interrupted", () => {
  const never = () => new Promise<never>(() => {});

  it.each([READ, WRITE])("isn't repeated after a restart during %s, and its result is unknown", async (interrupted) => {
    const directory = mkdtempSync(join(tmpdir(), "hermano-"));
    running.push({ stop: () => rmSync(directory, { recursive: true, force: true }) });
    const databasePath = join(directory, "db.sqlite3");
    const t = await prepare([editCall()], EDITS_ONLY, { databasePath });
    t.github.override = (name) => (name === interrupted ? never() : undefined);
    t.addRule();
    const alertId = await t.fire();
    await vi.waitFor(() => expect(t.called().at(-1)).toBe(interrupted));
    const before = t.called();
    t.db.$client.close();

    const next = setup(t.llm, { servers: t.servers, databasePath });
    resumeRunningDelegations(next.db, next.config);

    expect((await next.finished(alertId)).outcome).toBe("resolved");
    expect(t.called()).toEqual(before);
    expect(t.results()).toEqual([UNKNOWN_RESULT]);
  });

  it.each([READ, WRITE])("stops with its run during %s", async (interrupted) => {
    const t = await prepare([editCall()], EDITS_ONLY);
    let cancelled = false;
    t.github.override = (name, _args, signal) => {
      if (name !== interrupted) return undefined;
      signal.addEventListener("abort", () => (cancelled = true));
      return never();
    };
    const alertId = await t.fire();
    await t.delegate(alertId);
    await vi.waitFor(() => expect(t.called().at(-1)).toBe(interrupted));
    const before = t.called();
    expect(await t.cancel(alertId)).toBe(200);
    await vi.waitFor(() => expect(cancelled).toBe(true));
    expect(t.called()).toEqual(before);
    expect(t.github.files.get(KEY)).toBe(FILE);
  });

  it("isn't written again when the connection fails while it is", async () => {
    const t = await prepare([editCall()], EDITS_ONLY);
    t.github.override = async (name) => {
      if (name !== WRITE) return undefined;
      await t.mcp.stop();
      await t.mcp.start();
      return never();
    };
    await t.run();
    expect(t.called()).toEqual([READ, WRITE]);
    expect(t.results()).toEqual([expect.stringMatching(/^Error: writing the file failed: .*may still have taken effect/)]);
  });
});
