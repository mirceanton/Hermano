import { describe, expect, it } from "vitest";
import { ASK_TOOL, parseQuestions } from "./ask.js";

const choices = (...values: string[]) => ({ questions: [{ question: "Which?", choices: values }] });
const many = <T>(length: number, item: (i: number) => T) => Array.from({ length }, (_, i) => item(i));

describe("parseQuestions", () => {
  it("accepts questions up to the limits", () => {
    const questions = many(10, () => ({ question: "q".repeat(2000), choices: many(20, (i) => String(i).padStart(200, "c")) }));
    expect(parseQuestions({ questions })).toHaveProperty("questions.length", 10);
  });

  it.each([
    ["too many questions", { questions: many(11, () => ({ question: "q" })) }],
    ["a question that is too long", { questions: [{ question: "q".repeat(2001) }] }],
    ["too many choices", choices(...many(21, String))],
    ["a choice that is too long", choices("a", "b".repeat(201))],
  ])("refuses %s, naming the limit", (_, args) => {
    expect(parseQuestions(args)).toEqual({ error: expect.stringMatching(/^the questions were not accepted:[^]*(10|2000|20|200)\b/) });
  });

  it.each([[["only"]], [["same", "same"]], [["a b", "a\u00A0b"]], [["\u26A0", "\u26A0\uFE0F"]], [["caf\u00E9", "cafe\u0301"]]])("refuses choices that leave nothing to choose from: %j", (values) => {
    expect(parseQuestions(choices(...values))).toEqual({ error: expect.stringContaining("at least two different choices") });
  });

  it("keeps choices that look different, and takes none at all as free text", () => {
    expect(parseQuestions(choices("Yes", "Yes\u200B", "Yes"))).toMatchObject({ questions: [{ choices: ["Yes", "Yes\u200B"] }] });
    expect(parseQuestions(choices())).toMatchObject({ questions: [{ choices: [], multiple: false }] });
  });

  it("tells the model the limits beforehand", () => {
    expect(ASK_TOOL.function.parameters).toMatchObject({ properties: { questions: { maxItems: 10, items: { properties: { question: { maxLength: 2000 }, choices: { maxItems: 20, items: { maxLength: 200 } } } } } } });
  });
});
