import { z } from "zod";
import { labelMapsEqual, type LabelMap, type RuleInput } from "@hermano/shared";
import type { DbClient } from "../db/client.js";
import type { DelegationRuleRow } from "../db/schema.js";
import type { ProfilesConfig } from "../profiles/config.js";
import { createRule, getRule, listRules, updateRule } from "./queries.js";

/** The saved rule, or why it was refused; nothing is saved then. */
export type SaveRuleResult = { rule: DelegationRuleRow } | { refused: "invalid" | "duplicate" | "not_found"; error: string };

const NOT_FOUND: SaveRuleResult = { refused: "not_found", error: "rule not found" };

const TIMEOUT_ERROR = "timeouts must be positive whole numbers of milliseconds";
const LIMIT_ERROR = "limits must be positive whole numbers";

/** What each field accepts and how it is stored. The first problem is the one reported, in the order of the fields here. */
function ruleSchema(isUsableProfile: (name: string) => boolean) {
  const required = (missing: string, malformed: string) => ({ error: (issue: { input?: unknown }) => (issue.input == null ? missing : malformed) });
  const flag = (name: string) => z.boolean(`${name} must be true or false`);
  const override = (error: string) => z.int(error).positive(error).nullable();

  return z.object(
    {
      name: z.string(required("name is required", "name must be text")).trim().min(1, "name is required"),
      matchers: z
        .record(z.string(), z.string("the value of a matcher must be text"), required("at least one matcher is required", "matchers must be an object of labels and their values"))
        .refine((matchers) => Object.keys(matchers).length > 0, "at least one matcher is required"),
      enabled: flag("enabled"),
      profile: z.string("profile must be the name of a profile, or null").refine(isUsableProfile, "profile not found").nullable(),
      // A blank template means "use the default", stored as null.
      messageTemplate: z
        .string("messageTemplate must be text, or null")
        .nullable()
        .transform((template) => (template?.trim() ? template : null)),
      yolo: flag("yolo"),
      dispatchTimeoutMs: override(TIMEOUT_ERROR),
      awaitingInputTimeoutMs: override(TIMEOUT_ERROR),
      maxTurns: override(LIMIT_ERROR),
      maxTokens: override(LIMIT_ERROR),
    } satisfies { [Field in keyof RuleInput]: z.ZodType<RuleInput[Field]> },
    "a rule must be a JSON object",
  );
}

function invalid(error: z.ZodError): SaveRuleResult {
  return { refused: "invalid", error: error.issues[0]!.message };
}

/** Refuses matchers that another rule already has exactly, whatever its name and even if it is disabled. */
function duplicate(db: DbClient, matchers: LabelMap, ownId?: number): SaveRuleResult | null {
  const taken = listRules(db).some((rule) => rule.id !== ownId && labelMapsEqual(rule.matchers, matchers));
  return taken ? { refused: "duplicate", error: "a rule with these exact matchers already exists" } : null;
}

/** Saves a new rule from unchecked input. It needs a name and matchers; the rest has defaults. */
export function addRule(db: DbClient, profiles: ProfilesConfig | null, input: unknown): SaveRuleResult {
  const schema = ruleSchema((name) => profiles?.profiles.has(name) ?? false);
  const { name, matchers, enabled, yolo } = schema.shape;
  const orDefault = (flag: typeof enabled, fallback: boolean) => flag.nullish().transform((value) => value ?? fallback);
  const parsed = schema.partial().extend({ name, matchers, enabled: orDefault(enabled, true), yolo: orDefault(yolo, false) }).safeParse(input ?? {});
  if (!parsed.success) return invalid(parsed.error);

  return duplicate(db, parsed.data.matchers) ?? { rule: createRule(db, parsed.data) };
}

/**
 * Changes the given fields of a rule from unchecked input, and leaves omitted ones alone. Only what is given is checked,
 * so a rule stored before a check existed can still be disabled, for one.
 */
export function editRule(db: DbClient, profiles: ProfilesConfig | null, id: number, input: unknown): SaveRuleResult {
  const current = getRule(db, id);
  if (!current) return NOT_FOUND;
  // A profile that has disappeared from the config file may stay, so the rest of the rule can still be edited.
  const parsed = ruleSchema((name) => name === current.profile || (profiles?.profiles.has(name) ?? false))
    .partial()
    .safeParse(input ?? {});
  if (!parsed.success) return invalid(parsed.error);

  const refusal = parsed.data.matchers && duplicate(db, parsed.data.matchers, id);
  if (refusal) return refusal;
  const rule = updateRule(db, id, parsed.data);
  return rule ? { rule } : NOT_FOUND;
}
