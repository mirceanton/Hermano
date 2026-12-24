import { describe, expect, it } from "vitest";
import { createTestDb } from "../db/test-helpers.js";
import { parseProfilesConfig } from "../profiles/config.js";
import { createRule, rulesWithMissingProfileWarning } from "./queries.js";

const profiles = parseProfilesConfig(
  `
llms: { gateway: { baseUrl: "http://gateway.test/v1" } }
profiles: { sre: { default: true, llm: gateway, model: m, systemPrompt: p } }
`,
  {},
);

describe("rulesWithMissingProfileWarning", () => {
  it("names the rules whose profile isn't in the config file, and stays quiet otherwise", () => {
    const db = createTestDb();
    const rule = (name: string, profile: string | null) => createRule(db, { name, matchers: { name }, enabled: true, profile });
    rule("plain", null);
    rule("good", "sre");
    expect(rulesWithMissingProfileWarning(db, profiles)).toBeNull();

    rule("bad", "gone");
    expect(rulesWithMissingProfileWarning(db, profiles)).toContain('1 delegation rule(s)');
    expect(rulesWithMissingProfileWarning(db, profiles)).toContain('"bad" (profile "gone")');
  });

  it("names the rules that need the default profile when there is none", () => {
    const db = createTestDb();
    expect(rulesWithMissingProfileWarning(db, null)).toBeNull();
    createRule(db, { name: "plain", matchers: { a: "b" }, enabled: true });
    expect(rulesWithMissingProfileWarning(db, null)).toContain('"plain" (the default profile)');
  });
});
