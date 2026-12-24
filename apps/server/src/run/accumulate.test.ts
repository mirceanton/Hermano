import { describe, expect, it } from "vitest";
import { ResponseAccumulator } from "./accumulate.js";

/** The message put together from these deltas. */
function message(...deltas: object[]) {
  const turn = new ResponseAccumulator();
  for (const delta of deltas) turn.add({ choices: [{ index: 0, delta }] });
  return turn.response().choices[0]!.message as unknown as Record<string, unknown>;
}
const call = (index: number | undefined, id: string | undefined, name: string | undefined, args: string) => ({ tool_calls: [{ index, id, function: { name, arguments: args } }] });

describe("ResponseAccumulator", () => {
  it("joins texts, and leaves out what stayed empty", () => {
    expect(message({ role: "assistant", content: "" }, { reasoning_content: "hm" }, { reasoning_content: "m" }, { content: null })).toEqual({ role: "assistant", reasoning_content: "hmm" });
  });

  it("joins the arguments of interleaved calls", () => {
    expect(message(call(0, "a", "x", ""), call(1, "b", "y", "{"), call(0, undefined, undefined, "{}"), call(1, "", "", "}")).tool_calls).toEqual([
      { id: "a", function: { name: "x", arguments: "{}" } },
      { id: "b", function: { name: "y", arguments: "{}" } },
    ]);
  });

  it.each([
    ["gives all the same index", [call(0, "a", "x", "{}"), call(0, "b", "x", "{"), call(0, undefined, undefined, "}")]],
    ["gives no index", [call(undefined, "a", "x", "{}"), call(undefined, "b", "x", "{"), call(undefined, undefined, undefined, "}")]],
    ["changes the ID in every chunk", [call(0, "a", "x", "{"), call(0, "z", undefined, "}"), call(1, "b", "x", "{}")]],
  ])("tells calls apart when a gateway %s", (_, deltas) => {
    const calls = message(...deltas).tool_calls as { function: { arguments: string } }[];
    expect(calls.map((c) => c.function.arguments)).toEqual(["{}", "{}"]);
  });

  it("puts signed reasoning together again, as it has to be sent back unchanged", () => {
    const blocks = (...thinking_blocks: object[]) => ({ thinking_blocks });
    expect(
      message(
        blocks({ type: "thinking", thinking: "a" }),
        blocks({ type: "thinking", thinking: "b" }),
        blocks({ type: "thinking", thinking: "", signature: "s1" }),
        blocks({ type: "thinking", thinking: "c", signature: "s2" }),
        blocks({ type: "redacted_thinking", data: "x" }),
        blocks({ type: "redacted_thinking", data: "y" }),
      ).thinking_blocks,
    ).toEqual([
      { type: "thinking", thinking: "ab", signature: "s1" },
      { type: "thinking", thinking: "c", signature: "s2" },
      { type: "redacted_thinking", data: "x" },
      { type: "redacted_thinking", data: "y" },
    ]);
    const details = (index: number, type: string, fields: object) => ({ reasoning_details: [{ index, type, ...fields }] });
    expect(message(details(0, "reasoning.text", { text: "a" }), details(0, "reasoning.text", { text: "b" }), details(0, "reasoning.encrypted", { data: "x" })).reasoning_details).toEqual([
      { index: 0, type: "reasoning.text", text: "ab" },
      { index: 0, type: "reasoning.encrypted", data: "x" },
    ]);
  });
});
