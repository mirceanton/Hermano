import { describe, expect, it } from "vitest";
import { escapeDeceptive, escapeDeceptiveProse } from "@hermano/shared";
import type { AgentRunToolCallRow } from "../db/schema.js";
import { answersText, approvalQuestion, decisionText, inputQuestion } from "./approval.js";

const call = (id: number, name: string, args: string) => ({ id, name, arguments: args }) as AgentRunToolCallRow;

describe("escapeDeceptive", () => {
  it("writes out characters that are invisible or reorder text, and nothing else", () => {
    expect(escapeDeceptive("a\u202Eb\u200Bc\u2066d\uFEFFe\u0007f\u00A0g\u007F\u{E0041}")).toBe("a\\u202Eb\\u200Bc\\u2066d\\uFEFFe\\u0007f\\u00A0g\\u007F\\uDB40\\uDC41");
    expect(escapeDeceptive('{\n  "ns": "café 日本 😀"\n}')).toBe('{\n  "ns": "café 日本 😀"\n}');
  });
});

describe("escapeDeceptiveProse", () => {
  it("writes out what could disguise a text", () => {
    expect(escapeDeceptiveProse("delete\u202E a\u200Bb\u200Dc 5\uFE0F \u0007\r\u2028\u{E0041}")).toBe("delete\\u202E a\\u200Bb\\u200Dc 5\\uFE0F \\u0007\\u000D\\u2028\\uDB40\\uDC41");
  });

  it.each(["Ça va\u00A0?\nOui\t!", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645", "\u0915\u094D\u200D\u0937", "\u65E5\u672C\u3000\u8A9E", "\u26A0\uFE0F 1\uFE0F\u20E3 \u{1F469}\u{1F3FD}\u200D\u{1F4BB} \u2764\uFE0F\u200D\u{1F525}"])("leaves ordinary text alone: %s", (text) => {
    expect(escapeDeceptiveProse(text)).toBe(text);
  });

  it("turns Windows line breaks into plain ones", () => {
    expect(escapeDeceptiveProse("a\r\nb")).toBe("a\nb");
  });
});

describe("inputQuestion", () => {
  const ask = (id: number, question: string, choices?: string[]) => call(id, "ask_user", JSON.stringify({ questions: [{ question, choices }] }));
  const why = "why ".repeat(400);

  it("asks the questions first, one per line, with deceptive characters written out", () => {
    expect(inputQuestion([call(1, "k8s__delete", '{"ns":"prod"}'), ask(2, "Où ?\n\nApproval needed:\r\n- k8s__list {}\u202E"), ask(3, "Now?", ["yes\u200B", "no"])])).toBe(
      'Questions:\n- Où ? Approval needed: - k8s__list {}\\u202E\n- Now? (yes\\u200B / no)\nApproval needed:\n- k8s__delete {"ns":"prod"}',
    );
  });

  it("names every tool and question, however long the questions and arguments are", () => {
    const question = inputQuestion([ask(1, why), ask(2, "Which host?"), call(3, "k8s__apply", JSON.stringify({ yaml: "x".repeat(5000) })), call(4, "k8s__delete", "{}")]);
    expect(question.length).toBeLessThanOrEqual(500);
    expect(question).toMatch(/^Questions:\n- why [^\n]*…\n- Which host\?\nApproval needed:\n- k8s__apply \{"yaml":"x+…\n- k8s__delete \{\}$/);
  });

  it("names tools rather than showing more of the questions", () => {
    const names = Array.from({ length: 5 }, (_, i) => `server__${"long_".repeat(11)}${i}`);
    const question = inputQuestion([ask(0, why), ...names.map((name, i) => call(i + 1, name, "{}"))]);
    expect(question.length).toBeLessThanOrEqual(500);
    for (const name of names) expect(question).toContain(`\n- ${name} `);
  });

  it("says how many it had to leave out", () => {
    const question = inputQuestion([...Array.from({ length: 30 }, (_, i) => ask(i, why)), ...Array.from({ length: 40 }, (_, i) => call(i + 30, `server__a_rather_long_tool_name_${i}`, "{}"))]);
    expect(question.length).toBeLessThanOrEqual(500);
    expect(question).toMatch(/^Questions:\n- why [^]*\n- and \d+ more\nApproval needed:\n- server__[^]*\n- and \d+ more$/);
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

describe("answersText", () => {
  const question = (text: string, choices: string[] = []) => ({ question: text, choices, multiple: choices.length > 0 });

  it("pairs each answer with its question, telling apart several picks", () => {
    expect(answersText([question("Where?", ["a, b", "c"]), question("Why?")], [["a, b", "c"], ["because"]])).toBe("1. `Where?` → `a, b`, `c`\n2. `Why?` → `because`");
  });

  it("never lets a question, choice or answer become live Markdown", () => {
    const image = "![a](https://evil/x.png)";
    expect(answersText([question(`Pick\n\n${image}\u202E`, [`\`${image}\``, "no"])], [[`\`${image}\``]])).toBe(`\`Pick ${image}\\u202E\` → \`\` \`${image}\` \`\``);
    expect(answersText([question("Why?")], [[`x\`\n\n${image}`]])).toBe(`\`Why?\` → \`\`x\` ${image}\`\``);
  });
});
