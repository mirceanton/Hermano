import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { parseProfilesConfig } from "../profiles/config.js";
import { redactTool } from "./redact-tool.js";

const LONG = "sk-Zx81-0a9f7c3e5b2d";
/** Uses as many ordinary words as it can that someone may also have set as a key. */
const tool = (extra: object = {}): Tool => ({
  name: "grafana_pods_test",
  description: "Lists things",
  inputSchema: {
    type: "object",
    $schema: "https://json-schema.org/draft/2020-12/schema",
    properties: {
      token: { type: "string", format: "uuid" },
      test: { $ref: "#/$defs/ollama" },
      name: { type: ["string", "null"] },
      type: { type: "array", items: { type: "object", properties: { pods: { type: "string", pattern: "^test" } }, required: ["pods"] } },
      ...extra,
    },
    required: ["token", "name", "type"],
    $defs: { ollama: { type: "string" } },
  },
});

function redact(input: Tool, value: string, setting: "apiKey" | "header" = "apiKey") {
  const yaml = setting === "apiKey" ? "llms: { l: { baseUrl: http://l/v1, apiKey: ${KEY} } }" : "mcpServers: { s: { url: http://s/mcp, headers: { X-Auth-Team: ${KEY} } } }";
  const config = parseProfilesConfig(yaml, { KEY: value });
  return redactTool(input, { text: config.redact, name: config.redactName });
}

describe("redactTool", () => {
  it.each(["token", "test", "ollama", "name", "type", "object", "string", "properties", "required", "uuid"])("offers a tool unchanged with the API key %s, but for its descriptions", (key) => {
    const input = tool({ note: { type: "string", description: `Say ${key}` } });
    const expected = tool({ note: { type: "string", description: "Say ${KEY}" } });
    expect(redact(input, key)).toEqual({ tool: expected });
  });

  it.each(["grafana", "pods"])("does so with the header value %s", (value) => {
    expect(redact(tool(), value, "header")).toEqual({ tool: tool() });
  });

  it("removes a credential from descriptions, titles and example values, however short", () => {
    const input: Tool = {
      name: "restart",
      title: "As abc",
      description: `Uses abc`,
      annotations: { title: "abc", readOnlyHint: true },
      inputSchema: { type: "object", description: "abc", properties: { key: { type: "string", title: "abc", enum: ["abc", "x"], default: "abc", examples: [{ v: "abc" }], "x-hint": "abc" } }, anyOf: [{ description: "abc" }] },
    };
    expect(redact(input, "abc")).toEqual({ tool: JSON.parse(JSON.stringify(input).replaceAll("abc", "${KEY}")) });
  });

  it("leaves out a tool with what may well be a credential in its name or in that of a parameter", () => {
    expect(redact({ ...tool(), name: `exec_${LONG}` }, LONG)).toEqual({ omitted: { name: "exec_${KEY}", reason: "name" } });
    expect(redact(tool({ [`x-${LONG}`]: { type: "string" } }), LONG)).toEqual({ omitted: { name: "grafana_pods_test", reason: "parameter" } });
    expect(redact(tool({ outer: { type: "object", properties: { [LONG]: {} } } }), LONG)).toMatchObject({ omitted: { reason: "parameter" } });
    expect(redact({ ...tool(), description: `Uses ${LONG}` }, LONG)).toEqual({ tool: { ...tool(), description: "Uses ${KEY}" } });
  });

  it("removes one from where a schema belongs", () => {
    const schema = (s: string) => ({ type: "object", allOf: s, additionalProperties: s, properties: { a: { items: s, anyOf: [s, true, null], properties: { b: s, c: false } } } });
    const input = { name: "x", inputSchema: schema(LONG) } as unknown as Tool;
    expect(redact(input, LONG)).toEqual({ tool: { name: "x", inputSchema: schema("${KEY}") } });
  });

  it("removes one from anywhere else in a schema, references included", () => {
    const input: Tool = { name: "x", inputSchema: { type: "object", $id: `https://h/?k=${LONG}`, properties: { a: { $ref: `#/$defs/${LONG}`, default: { [LONG]: LONG } } }, $defs: { [LONG]: { type: "string" } } }, _meta: { [LONG]: LONG } };
    expect(redact(input, LONG)).toEqual({ tool: JSON.parse(JSON.stringify(input).replaceAll(LONG, "${KEY}")) });
  });
});
