import { describe, expect, it } from "vitest";
import type { ToolPolicy } from "@hermano/shared";
import { argumentRefusal, callPolicy, editSetting, isUsable, toolSetting } from "./policy.js";
import type { ArgumentRule, ProfileConfig } from "./config.js";

const rule = (when: Record<string, string>, policy: ToolPolicy = "allow"): ArgumentRule => ({ when, shownWhen: when, policy });
/** Arguments as they come from the model. */
const parsed = (json: string) => JSON.parse(json) as Record<string, unknown>;

describe("callPolicy", () => {
  it("applies one policy to every call", () => {
    for (const policy of ["allow", "ask", "deny"] as const) expect(callPolicy(policy, { any: [1] })).toBe(policy);
  });

  it("applies the first rule that matches, and denies a call that none does", () => {
    const rules = [rule({ kind: "Job", ns: "prod" }, "ask"), rule({ kind: "Job" }), rule({ kind: "*Set" }, "deny"), rule({ kind: "Stateful*" })];
    expect(callPolicy(rules, { kind: "Job", ns: "prod" })).toBe("ask");
    expect(callPolicy(rules, { kind: "Job", ns: "dev", other: {} })).toBe("allow");
    expect(callPolicy(rules, { kind: "StatefulSet" })).toBe("deny");
    expect(callPolicy(rules, { kind: "Pod" })).toBe("deny");
    expect(callPolicy(rules, {})).toBe("deny");
  });

  it("never matches a rule without conditions", () => {
    expect(callPolicy([rule({})], {})).toBe("deny");
    expect(callPolicy([], {})).toBe("deny");
  });

  it.each([
    ["Job", "Job", true],
    ["Job", "job", false],
    ["Job", "Job ", false],
    ["Job", "CronJob", false],
    ["Job", "Job\n", false],
    ["", "", true],
    ["", "x", false],
    ["*", "", true],
    ["*", "a/b\nc", true],
    ["hermano/*", "hermano/fix/pvc", true],
    ["hermano/*", "hermano/", true],
    ["hermano/*", "hermano", false],
    ["hermano/*", "x/hermano/fix", false],
    ["hermano/*", "main\nhermano/x", false],
    ["*.yaml", "apps/a.yaml", true],
    ["*.yaml", "apps/a.yaml\n", false],
    ["apps/*/values.yaml", "apps/values.yaml", false],
    ["ab*ba", "aba", false],
    ["ab*ba", "abba", true],
    ["a*b*c", "a1b2b3c", true],
    ["a*b*c", "a1c", false],
    ["a*b*b", "ab", false],
    ["a**b", "ab", true],
    // Nothing but * is special.
    ["a.c", "abc", false],
    ["a.c", "a.c", true],
    [".*", "anything", false],
    ["^(a|b)[c]+$?{1}\\d", "^(a|b)[c]+$?{1}\\d", true],
    ["(a|b)*", "ax", false],
    ["\\*", "\\x", true],
  ])("compares %j with %j", (pattern, value, matches) => {
    expect(callPolicy([rule({ arg: pattern })], { arg: value })).toBe(matches ? "allow" : "deny");
  });

  it("compares numbers and booleans as text", () => {
    expect(callPolicy([rule({ n: "1", on: "true" })], { n: 1, on: true })).toBe("allow");
    expect(callPolicy([rule({ n: "1", on: "true" })], { n: "1", on: "true" })).toBe("allow");
    expect(callPolicy([rule({ n: "1" })], { n: 10 })).toBe("deny");
    expect(callPolicy([rule({ n: "0" })], { n: false })).toBe("deny");
  });

  it.each(["{}", '{"arg":null}', '{"arg":["a"]}', '{"arg":[]}', '{"arg":{"toString":"a"}}', '{"other":{"arg":"a"}}', '{"__proto__":{"arg":"a"}}'])("doesn't match a missing, null, list or object argument: %s", (json) => {
    for (const pattern of ["*", "a", "null", "undefined", "[object Object]"]) expect(callPolicy([rule({ arg: pattern })], parsed(json))).toBe("deny");
  });

  it("only looks at the call's own arguments", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      const rules = [rule(Object.fromEntries([[name, "*"]]))];
      expect(callPolicy(rules, {})).toBe("deny");
      expect(callPolicy(rules, parsed(`{"${name}":"x"}`))).toBe("allow");
    }
  });

  it("denies a call that also has a checked argument under another spelling, which the server may use instead", () => {
    const rules = [rule({ kind: "Job" }), rule({ ns: "dev" })];
    for (const name of ["Kind", "KIND", "\u212Aind", "NS", "n\u017F"]) {
      expect(callPolicy(rules, { kind: "Job", [name]: "Secret" })).toBe("deny");
      expect(callPolicy(rules, { [name]: "Secret", kind: "Job" })).toBe("deny");
    }
    expect(callPolicy([rule({ kind: "Job" }), rule({ Kind: "Job" }, "deny")], { kind: "Job", Kind: "Secret" })).toBe("deny");
    expect(callPolicy(rules, { kind: "Job", kinds: "Secret" })).toBe("allow");
  });

  it("takes no longer for a text that is made to be slow to match", () => {
    const start = performance.now();
    expect(callPolicy([rule({ arg: `${"a*".repeat(50)}b` })], { arg: "a".repeat(200_000) })).toBe("deny");
    expect(callPolicy([rule({ arg: `${"*a".repeat(50)}*b*c` })], { arg: `${"a".repeat(200_000)}c` })).toBe("deny");
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("isUsable", () => {
  it("is false only if every call is denied", () => {
    expect((["allow", "ask", "deny"] as const).map(isUsable)).toEqual([true, true, false]);
    expect(isUsable([rule({ a: "b" }, "deny"), rule({ a: "c" }, "ask")])).toBe(true);
    expect(isUsable([rule({ a: "b" }, "deny")])).toBe(false);
  });
});

describe("toolSetting", () => {
  it("prefers the profile's exception over its default", () => {
    const rules = [rule({ a: "b" })];
    const profile = { defaultPolicy: "allow", mcpServers: new Map([["k8s", { delete: rules }]]) } as unknown as ProfileConfig;
    expect(toolSetting(profile, "k8s", "delete")).toBe(rules);
    expect(toolSetting(profile, "k8s", "constructor")).toBe("allow");
  });
});

describe("editSetting", () => {
  const tools = { read: "get", write: "put" };
  const setting = (settings: Record<string, unknown>, edits?: unknown, defaultPolicy: ToolPolicy = "allow") =>
    editSetting({ defaultPolicy, mcpServers: new Map([["gh", settings]]), fileEdits: new Map(edits ? [["gh", edits]] : []) } as unknown as ProfileConfig, "gh", tools);

  it("is the profile's own for file edits, otherwise that of the tool that writes", () => {
    const rules = [rule({ branch: "bot/*" })];
    expect(setting({ put: "deny" }, rules)).toBe(rules);
    expect(setting({ put: "allow" }, "deny")).toBe("deny");
    expect(setting({ put: rules })).toBe(rules);
    expect(setting({ put: "deny" })).toBe("deny");
    expect(setting({ get: "allow" }, undefined, "deny")).toBe("deny");
  });

  it("denies everything if the file can't be read, or a rule needs what is only known afterwards", () => {
    expect(setting({ get: "deny" }, "allow")).toBe("deny");
    expect(setting({ get: [rule({ path: "a" }, "deny")] }, "allow")).toBe("deny");
    for (const name of ["content", "sha", "SHA", "\u017fha"]) expect(setting({ put: [rule({ branch: "bot/*" }), rule({ [name]: "x" }, "deny")] })).toBe("deny");
  });
});

describe("argumentRefusal", () => {
  it("lists the rules as written in the file, never the values of variables", () => {
    const text = argumentRefusal([
      { when: { owner: "hunter2", branch: "hermano/*" }, shownWhen: { owner: "${OWNER}", branch: "hermano/*" }, policy: "allow" },
      rule({ kind: "Pod" }, "ask"),
      rule({ kind: "Node" }, "deny"),
    ]);
    expect(text).toContain("because of its arguments; it was not made");
    expect(text).toContain('- owner = "${OWNER}" and branch = "hermano/*": allowed\n- kind = "Pod": allowed after a person\'s approval\n- kind = "Node": refused\n');
    expect(text).not.toContain("hunter2");
  });
});
