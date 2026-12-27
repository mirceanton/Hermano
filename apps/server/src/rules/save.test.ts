import { describe, expect, it } from "vitest";
import type { DelegationRuleRow } from "../db/schema.js";
import { createTestDb } from "../db/test-helpers.js";
import { parseProfilesConfig } from "../profiles/config.js";
import { createRule, getRule, listRules } from "./queries.js";
import { addRule, editRule, type SaveRuleResult } from "./save.js";

const profiles = parseProfilesConfig(
  `
llms: { gateway: { baseUrl: "http://gateway.test/v1" } }
profiles: { sre: { default: true, llm: gateway, model: m, systemPrompt: p } }
`,
  {},
);

function setup() {
  const db = createTestDb();
  const add = (input: unknown) => addRule(db, profiles, input);
  const edit = (id: number, input: unknown) => editRule(db, profiles, id, input);
  return { db, add, edit };
}

function saved(result: SaveRuleResult): DelegationRuleRow {
  if ("refused" in result) throw new Error(result.error);
  return result.rule;
}

const TIMEOUTS = "timeouts must be positive whole numbers of milliseconds";
const LIMITS = "limits must be positive whole numbers";

describe("what makes a rule valid", () => {
  it.each([
    ["a blank name", { name: " \n" }, "name is required"],
    ["no name", { name: null }, "name is required"],
    ["a numeric name", { name: 5 }, "name must be text"],
    ["empty matchers", { matchers: {} }, "at least one matcher is required"],
    ["no matchers", { matchers: null }, "at least one matcher is required"],
    ["a list of matchers", { matchers: ["a"] }, "matchers must be an object of labels and their values"],
    ["a numeric matcher value", { matchers: { a: 1 } }, "the value of a matcher must be text"],
    ["a missing matcher value", { matchers: { a: null } }, "the value of a matcher must be text"],
    ["enabled as text", { enabled: "yes" }, "enabled must be true or false"],
    ["yolo as a number", { yolo: 1 }, "yolo must be true or false"],
    ["an unknown profile", { profile: "nope" }, "profile not found"],
    ["a numeric profile", { profile: 5 }, "profile must be the name of a profile, or null"],
    ["a numeric template", { messageTemplate: 5 }, "messageTemplate must be text, or null"],
    ["a timeout of zero", { dispatchTimeoutMs: 0 }, TIMEOUTS],
    ["a timeout as text", { awaitingInputTimeoutMs: "5" }, TIMEOUTS],
    ["a fractional limit", { maxTurns: 1.5 }, LIMITS],
    ["a limit beyond what a number holds exactly", { maxTokens: 1e300 }, LIMITS],
  ])("refuses %s, for a new rule and an edited one", (_name, input, error) => {
    const { db, add, edit } = setup();
    const before = saved(add({ name: "r", matchers: { a: "b" } }));

    expect(add({ name: "new", matchers: { new: "yes" }, ...input })).toEqual({ refused: "invalid", error });
    expect(edit(before.id, input)).toEqual({ refused: "invalid", error });
    expect(listRules(db)).toEqual([before]);
  });

  it("refuses input that isn't an object, and a new rule without anything", () => {
    const { add, edit } = setup();
    const { id } = saved(add({ name: "r", matchers: { a: "b" } }));
    for (const input of ["text", [], 5]) {
      expect(add(input)).toEqual({ refused: "invalid", error: "a rule must be a JSON object" });
      expect(edit(id, input)).toEqual({ refused: "invalid", error: "a rule must be a JSON object" });
    }
    expect(add(undefined)).toEqual({ refused: "invalid", error: "name is required" });
    expect(add({ name: "new" })).toEqual({ refused: "invalid", error: "at least one matcher is required" });
  });

  it("refuses the exact matchers of another rule, even a disabled one, but not a rule's own", () => {
    const { add, edit } = setup();
    const error = { refused: "duplicate", error: "a rule with these exact matchers already exists" };
    saved(add({ name: "disabled", matchers: { a: "1", b: "2" }, enabled: false }));
    const { id } = saved(add({ name: "broader", matchers: { a: "1" } }));

    expect(add({ name: "new", matchers: { b: "2", a: "1" } })).toEqual(error);
    expect(edit(id, { matchers: { b: "2", a: "1" } })).toEqual(error);
    expect(saved(edit(id, { name: "renamed", matchers: { a: "1" } })).name).toBe("renamed");
  });
});

describe("addRule", () => {
  it("fills in the defaults and ignores what isn't a field of a rule", () => {
    const { add } = setup();
    const defaults = { enabled: true, profile: null, messageTemplate: null, yolo: false, dispatchTimeoutMs: null, awaitingInputTimeoutMs: null, maxTurns: null, maxTokens: null };
    expect(saved(add({ id: 50, name: " r ", matchers: { a: "b" } }))).toMatchObject({ id: 1, name: "r", matchers: { a: "b" }, ...defaults });

    const nulls = Object.fromEntries(Object.keys(defaults).map((field) => [field, null]));
    expect(saved(add({ name: "nulls", matchers: { c: "d" }, ...nulls }))).toMatchObject(defaults);
  });
});

describe("editRule", () => {
  const everything = { name: "r", matchers: { a: "b" }, enabled: false, profile: "sre", messageTemplate: " Look at it ", yolo: true, dispatchTimeoutMs: 1, awaitingInputTimeoutMs: 2, maxTurns: 3, maxTokens: 4 };

  it("leaves omitted fields alone, and takes null as the default", () => {
    const { add, edit } = setup();
    const { id } = saved(add(everything));
    expect(saved(edit(id, {}))).toMatchObject(everything);
    expect(saved(edit(id, { name: " renamed " }))).toMatchObject({ ...everything, name: "renamed" });

    const cleared = { profile: null, dispatchTimeoutMs: null, awaitingInputTimeoutMs: null, maxTurns: null, maxTokens: null };
    expect(saved(edit(id, { ...cleared, messageTemplate: " \n" }))).toMatchObject({ ...cleared, messageTemplate: null, enabled: false, yolo: true });
  });

  it("refuses null for enabled and yolo, rather than switching a disabled rule on", () => {
    const { db, add, edit } = setup();
    const { id } = saved(add(everything));
    for (const field of ["enabled", "yolo"]) expect(edit(id, { [field]: null })).toEqual({ refused: "invalid", error: `${field} must be true or false` });
    expect(getRule(db, id)).toMatchObject(everything);
  });

  it("says that a rule doesn't exist before anything else", () => {
    const { edit } = setup();
    for (const input of [{}, { name: "" }, { profile: "nope" }, "text"]) {
      expect(edit(99, input)).toEqual({ refused: "not_found", error: "rule not found" });
    }
  });

  it("can disable a stored rule that wouldn't be accepted today", () => {
    const { db, edit } = setup();
    const legacy = { name: "", matchers: {}, profile: "gone", maxTurns: 0 };
    const { id } = createRule(db, { ...legacy, enabled: true });

    expect(saved(edit(id, { enabled: false }))).toMatchObject({ ...legacy, enabled: false });
    expect(edit(id, { enabled: true, name: "" })).toEqual({ refused: "invalid", error: "name is required" });
    expect(getRule(db, id)?.enabled).toBe(false);
  });

  it("lets a profile stay that has disappeared from the config file, but not a different one", () => {
    const { db, edit } = setup();
    const { id } = createRule(db, { name: "r", matchers: { a: "b" }, enabled: true, profile: "gone" });
    expect(saved(edit(id, { name: "renamed", profile: "gone" }))).toMatchObject({ name: "renamed", profile: "gone" });
    expect(edit(id, { profile: "also gone" })).toEqual({ refused: "invalid", error: "profile not found" });
  });
});
