import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRunToolCallRow } from "../db/schema.js";
import { accessTo, offeredTools } from "./builtins.js";
import type { ToolAccess } from "./tools.js";

const call = (name: string, args: unknown, row: Partial<AgentRunToolCallRow> = {}) =>
  ({ name, arguments: typeof args === "string" ? args : JSON.stringify(args), argumentsRedacted: false, startedAt: null, ...row }) as AgentRunToolCallRow;
const question = call("ask_user", { questions: [{ question: "Which?" }] });
const report = call("report_outcome", { outcome: "resolved", summary: "Fixed", root_cause: "Disk" });
const wait = (row?: Partial<AgentRunToolCallRow>) => call("wait", { seconds: 60, reason: "rollout" }, row);

/** Stands in for the MCP tools of a run, which are only consulted about calls that aren't of a built-in tool. */
const mcp = (access?: ToolAccess) => ({
  access: vi.fn((): ToolAccess => {
    if (!access) throw new Error("a built-in tool isn't subject to the policy");
    return access;
  }),
});
/** The access to the first call of a turn. */
const access = (...turn: AgentRunToolCallRow[]) => accessTo(mcp(), turn[0]!, turn);

afterEach(() => void vi.useRealTimers());

describe("offeredTools", () => {
  it("puts the built-in tools first, always in the same order", () => {
    const definition = { type: "function" as const, function: { name: "k8s__get" } };
    expect(offeredTools({ definitions: () => [definition] }).map((tool) => tool.function.name)).toEqual(["report_outcome", "ask_user", "wait", "k8s__get"]);
  });
});

describe("accessTo", () => {
  it.each(["report_outcome", "ask_user", "wait"])("refuses arguments of %s that aren't an object or don't fit", (name) => {
    expect(access(call(name, "[1"))).toEqual({ refused: "the arguments are not a valid JSON object" });
    expect(access(call(name, {}))).toEqual({ refused: expect.stringMatching(/^the (report|questions|wait) (was|were) not accepted:\n/) });
  });

  it("passes a call of any other tool on to the policy, but never without a secret it contained", () => {
    const allowed = { needsApproval: false, call: async () => "ok" };
    const tools = mcp(allowed);
    expect(accessTo(tools, call("k8s__get", { ns: "a" }), [])).toBe(allowed);
    expect(tools.access).toHaveBeenCalledWith("k8s__get", { ns: "a" });
    const redacted = call("k8s__get", {}, { argumentsRedacted: true });
    expect(accessTo(tools, redacted, [])).toEqual({ refused: expect.stringContaining("one of Hermano's own credentials") });
    expect(accessTo(mcp({ refused: "denied" }), redacted, [])).toEqual({ refused: "denied" });
  });

  it("lets a report go ahead without a secret it contained", () => {
    expect(access({ ...report, argumentsRedacted: true })).toEqual({ report: { outcome: "resolved", summary: "Fixed", rootCause: "Disk" } });
  });

  it("refuses a report, valid or not, only if its turn also asks a question that a person will get", () => {
    const refused = { refused: expect.stringContaining("you asked a question in the same turn") };
    expect(access(report, question)).toEqual(refused);
    expect(access(call("report_outcome", {}), question)).toEqual(refused);
    expect(access(report, call("ask_user", { questions: [] }))).toHaveProperty("report");
  });

  it("leaves a question to a person", () => {
    expect(access(question)).toEqual({ questions: [{ question: "Which?", choices: [], multiple: false }] });
  });

  it("waits without approval, for as long as asked or until the run stops", async () => {
    vi.useFakeTimers();
    const waiting = access(wait());
    if (!("call" in waiting)) throw new Error("the wait was refused");
    expect(waiting.needsApproval).toBe(false);
    const done = vi.fn();
    const result = waiting.call(new AbortController().signal).finally(done);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe("Waited 60 s. Check the current state now.");

    const stop = new AbortController();
    const stopped = waiting.call(stop.signal);
    stop.abort(new Error("cancelled"));
    await expect(stopped).rejects.toThrow("cancelled");
  });

  it("skips a wait only once another one of its turn was made", () => {
    expect(access(wait(), wait())).toHaveProperty("call");
    expect(access(wait(), wait({ startedAt: new Date() }))).toEqual({ refused: expect.stringContaining("you already waited in this turn") });
  });
});
