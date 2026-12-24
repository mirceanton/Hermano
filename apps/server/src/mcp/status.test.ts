import type { McpServerStatus } from "@hermano/shared";
import { describe, expect, it } from "vitest";
import { McpStatusChecker } from "./status.js";

function setup() {
  const pending: ((status: McpServerStatus) => void)[] = [];
  const clock = { now: 0 };
  const checker = new McpStatusChecker(() => new Promise((resolve) => pending.push(resolve)), () => clock.now);
  const finish = async (error: string) => {
    pending.at(-1)!({ status: "unreachable", error });
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { checker, pending, clock, finish };
}

describe("McpStatusChecker", () => {
  it("answers at once and runs one check per server at a time", async () => {
    const { checker, pending, finish } = setup();
    expect(checker.get("a")).toEqual({ status: "checking" });
    expect(checker.get("a")).toEqual({ status: "checking" });
    expect(checker.start("a")).toEqual({ status: "checking" });
    expect(pending).toHaveLength(1);

    await finish("one");
    expect(checker.get("a")).toEqual({ status: "unreachable", error: "one" });
    expect(pending).toHaveLength(1);
  });

  it("checks again once the result is old, or when told to", async () => {
    const { checker, pending, clock, finish } = setup();
    checker.get("a");
    await finish("one");

    expect(checker.start("a")).toEqual({ status: "checking" });
    expect(checker.get("a")).toEqual({ status: "checking" });
    await finish("two");
    expect(checker.get("a")).toEqual({ status: "unreachable", error: "two" });

    clock.now += 10_000;
    expect(checker.get("a")).toEqual({ status: "checking" });
    expect(pending).toHaveLength(3);
  });
});
