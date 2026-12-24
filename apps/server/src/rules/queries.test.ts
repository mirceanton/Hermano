import { describe, expect, it } from "vitest";
import { createTestDb } from "../db/test-helpers.js";
import { createRule, rulesWithMissingProfileWarning } from "./queries.js";

describe("rulesWithMissingProfileWarning", () => {
  it("names the rules whose profile isn't in the config file, and stays quiet otherwise", () => {
    const db = createTestDb();
    const rule = (name: string, profile: string | null) => createRule(db, { name, matchers: { name }, enabled: true, agentId: null, profile });
    rule("plain", null);
    rule("good", "sre");
    expect(rulesWithMissingProfileWarning(db, new Set(["sre"]))).toBeNull();

    rule("bad", "gone");
    expect(rulesWithMissingProfileWarning(db, new Set(["sre"]))).toContain('1 delegation rule(s)');
    expect(rulesWithMissingProfileWarning(db, new Set(["sre"]))).toContain('"bad" (profile "gone")');
  });
});
