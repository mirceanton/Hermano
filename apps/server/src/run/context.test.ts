import { describe, expect, it } from "vitest";
import { capResult, MAX_RESULT_LENGTH, toMessages } from "./context.js";

describe("capResult", () => {
  it("leaves a result of up to the maximum length as it is", () => {
    const result = "x".repeat(MAX_RESULT_LENGTH);
    expect(capResult(result)).toBe(result);
  });

  it("keeps as much of the start as of the end of a longer one, and says exactly how much is gone", () => {
    for (const length of [MAX_RESULT_LENGTH + 1, 12_345_678]) {
      const capped = capResult("a".repeat(length / 2) + "b".repeat(Math.ceil(length / 2)));
      const [, start, removed, end] = /^(a+)\n\n\[([\d,]+) characters removed.*\]\n\n(b+)$/.exec(capped)!;
      expect(start!.length).toBe(end!.length);
      expect(start!.length + Number(removed!.replaceAll(",", "")) + end!.length).toBe(length);
      expect(capped.length).toBeLessThanOrEqual(MAX_RESULT_LENGTH);
    }
  });

  it("counts what was removed before when a capped result is shortened further", () => {
    const shortened = capResult(capResult("x".repeat(100_000)), 2_000);
    const [, start, removed, end] = /^(x+)\n\n\[([\d,]+) characters removed.*\]\n\n(x+)$/.exec(shortened)!;
    expect(start!.length + Number(removed!.replaceAll(",", "")) + end!.length).toBe(100_000);
    expect(shortened.length).toBeLessThanOrEqual(2_000);
  });

  it("never cuts through a character", () => {
    for (const shift of ["", "x"]) {
      for (const tail of ["", "x"]) expect(capResult(shift + "🚨".repeat(20_000) + tail)).not.toMatch(/\p{Surrogate}/u);
    }
  });
});

describe("toMessages", () => {
  it("counts what it adds to the system prompt while MCP servers are unreachable", () => {
    const estimate = (unreachableServers: string[]) => {
      const request = toMessages({ systemPrompt: "Look.", model: "m", contextLimit: 20_000, unreachableServers, steps: [{ kind: "prompt", message: { role: "user", content: "Disk full" } }] }, []);
      if ("tooLong" in request) throw new Error(request.tooLong);
      return { tokens: request.estimatedTokens, bytes: JSON.stringify(request.messages).length };
    };
    const [without, one] = [estimate([]), estimate(["grafana"])];
    expect(one.bytes).toBeGreaterThan(without.bytes + 100);
    expect(one.tokens - without.tokens).toBeCloseTo((one.bytes - without.bytes) / 3, -1);
  });
});
