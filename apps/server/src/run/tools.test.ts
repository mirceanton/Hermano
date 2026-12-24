import { describe, expect, it } from "vitest";
import { offeredToolName } from "./tools.js";

describe("offeredToolName", () => {
  it("is always valid, and unique per server and tool", () => {
    const pairs: [string, string][] = [
      ["k8s", "pods_list"],
      ["k8s", "pods.list"],
      ["k8s", "pods list"],
      ["a__b", "c"],
      ["a", "b__c"],
      ["a_", "b"],
      ["a", "_b"],
      ["prod cluster", "x"],
      ["prod.cluster", "x"],
      ["k8s", "x".repeat(100)],
      ["k8s", "x".repeat(101)],
    ];
    const names = pairs.map(([server, tool]) => offeredToolName(server, tool));
    expect(names[0]).toBe("k8s__pods_list");
    for (const name of names) expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(new Set(names).size).toBe(pairs.length);
  });
});
