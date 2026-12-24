import { describe, expect, it } from "vitest";
import { escapeDeceptive } from "@hermano/shared";
import type { AgentRunToolCallRow } from "../db/schema.js";
import { approvalQuestion, decisionText } from "./approval.js";

const call = (id: number, name: string, args: string) => ({ id, name, arguments: args }) as AgentRunToolCallRow;

describe("escapeDeceptive", () => {
  it("writes out characters that are invisible or reorder text, and nothing else", () => {
    expect(escapeDeceptive("a\u202Eb\u200Bc\u2066d\uFEFFe\u0007f\u00A0g\u007F\u{E0041}")).toBe("a\\u202Eb\\u200Bc\\u2066d\\uFEFFe\\u0007f\\u00A0g\\u007F\\uDB40\\uDC41");
    expect(escapeDeceptive('{\n  "ns": "café 日本 😀"\n}')).toBe('{\n  "ns": "café 日本 😀"\n}');
  });
});

describe("approvalQuestion", () => {
  it("names every tool, however long the arguments of the first are", () => {
    const question = approvalQuestion([call(1, "k8s__apply", JSON.stringify({ yaml: "x".repeat(5000) })), call(2, "k8s__delete", '{"ns":"prod"}')]);
    expect(question.length).toBeLessThanOrEqual(500);
    expect(question).toMatch(/^Approval needed:\n- k8s__apply \{"yaml":"x+…\n- k8s__delete \{"ns":"prod"\}$/);
  });

  it("says how many calls it had to leave out", () => {
    const question = approvalQuestion(Array.from({ length: 40 }, (_, i) => call(i, `server__a_rather_long_tool_name_${i}`, '{"a":1}')));
    expect(question.length).toBeLessThanOrEqual(500);
    const shown = question.match(/server__/g)!.length;
    expect(question).toMatch(new RegExp(`\n- and ${40 - shown} more$`));
  });

  it("shows the arguments as they will be used, on one line, with deceptive characters written out", () => {
    expect(approvalQuestion([call(1, "k8s__delete", '{"ns":"test", "ns":"prod\u202E", "x":"\\n- k8s__list"}')])).toBe(
      'Approval needed:\n- k8s__delete {"ns":"prod\\u202E","x":"\\n- k8s__list"}',
    );
  });
});

describe("decisionText", () => {
  it("tells calls of the same tool apart, in the order they were made", () => {
    const calls = [call(1, "k8s__delete", '{"pod":"a"}'), call(2, "k8s__delete", '{"pod":"`b`"}')];
    const decisions = [
      { id: "2", approved: false, reason: "still needed" },
      { id: "1", approved: true },
    ];
    expect(decisionText(calls, decisions)).toBe('1. Approved: `k8s__delete {"pod":"a"}`\n2. Rejected: ``k8s__delete {"pod":"`b`"}``\nReason: still needed');
  });
});
