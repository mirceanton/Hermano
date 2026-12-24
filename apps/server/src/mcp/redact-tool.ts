import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { OmittedTool } from "@hermano/shared";

export interface Redactors {
  /** For text (ProfilesConfig.redact). */
  text: (text: string) => string;
  /** For names and whatever else has to stay as it is to work (ProfilesConfig.redactName). */
  name: (text: string) => string;
}

/** Keywords whose value is one schema or several. */
const SCHEMAS = new Set(["items", "prefixItems", "additionalItems", "additionalProperties", "unevaluatedItems", "unevaluatedProperties", "propertyNames", "contains", "not", "if", "then", "else", "allOf", "anyOf", "oneOf", "contentSchema"]);
/** Keywords whose value is a mapping of names to schemas. */
const NAMED_SCHEMAS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
/** Keywords whose value isn't text but has a meaning of its own. */
const STRUCTURE = new Set(["type", "format", "pattern", "required", "dependentRequired", "dependencies", "$ref", "$schema", "$id", "id", "$anchor", "$dynamicRef", "$dynamicAnchor", "$recursiveRef", "$recursiveAnchor", "$vocabulary", "contentEncoding", "contentMediaType", "discriminator"]);

/**
 * Removes credentials from what a server says about a tool. One with a credential in its name, or in
 * that of a parameter, is left out: under a changed name it couldn't be called.
 */
export function redactTool(tool: Tool, redact: Redactors): { tool: Tool } | { omitted: OmittedTool } {
  const omitted = (reason: OmittedTool["reason"]) => ({ omitted: { name: redact.text(tool.name), reason } });
  if (redact.name(tool.name) !== tool.name) return omitted("name");

  let parameterChanged = false;
  const { name, inputSchema, outputSchema, ...rest } = tool;
  const redacted = {
    name,
    ...(redactValue(rest, redact.text, redact) as object),
    inputSchema: redactSchema(inputSchema, redact, () => (parameterChanged = true)),
    ...(outputSchema && { outputSchema: redactSchema(outputSchema, redact) }),
  } as Tool;
  return parameterChanged ? omitted("parameter") : { tool: redacted };
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Applies `onString` to every string in a value. Keys are names. */
function redactValue(value: unknown, onString: (text: string) => string, redact: Redactors): unknown {
  if (typeof value === "string") return onString(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, onString, redact));
  if (!isMapping(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact.name(key), redactValue(item, onString, redact)]));
}

function redactSchema(schema: unknown, redact: Redactors, onParameterChanged = () => {}): unknown {
  if (Array.isArray(schema)) return schema.map((item) => redactSchema(item, redact, onParameterChanged));
  // Besides a mapping, it can be true or false. Servers may send anything else, though.
  if (!isMapping(schema)) return redactValue(schema, redact.text, redact);
  return Object.fromEntries(
    Object.entries(schema).map(([keyword, value]) => {
      const key = redact.name(keyword);
      if (SCHEMAS.has(keyword)) return [key, redactSchema(value, redact, onParameterChanged)];
      if (NAMED_SCHEMAS.has(keyword) && isMapping(value)) {
        const entries = Object.entries(value).map(([name, item]) => {
          const newName = redact.name(name);
          if (keyword === "properties" && newName !== name) onParameterChanged();
          return [newName, redactSchema(item, redact, onParameterChanged)];
        });
        return [key, Object.fromEntries(entries)];
      }
      return [key, redactValue(value, STRUCTURE.has(keyword) ? redact.name : redact.text, redact)];
    }),
  );
}
