import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config.js";
import { parseProfilesConfig } from "./config.js";

const ENV = { LLM_API_KEY: "llm-secret", K8S_MCP_TOKEN: "k8s-secret", CLIENT_SECRET: "oauth-secret" };

const FULL = `
llms:
  gateway: { baseUrl: http://gateway.ai:4000/v1, apiKey: \${LLM_API_KEY} }
mcpServers:
  open: { url: http://open:8080/mcp }
  kubernetes: { url: http://k8s-mcp:8080/mcp, bearerToken: \${K8S_MCP_TOKEN} }
  grafana:
    url: https://grafana.example.com/mcp
    headers:
      X-Api-Key: \${K8S_MCP_TOKEN}
      Authorization: Basic \${LLM_API_KEY}
  cloud:
    url: https://cloud.example.com/mcp
    oauth:
      tokenUrl: https://idp.example.com/token
      clientId: hermano
      clientSecret: "\${CLIENT_SECRET}"
      scope: mcp
profiles:
  sre:
    default: true
    llm: gateway
    model: some-model
    contextLimit: 200000
    systemPrompt: You look after a homelab cluster...
    defaultPolicy: allow
    mcpServers:
      kubernetes:
        tools: { pods_list: allow, pods_exec: deny }
      grafana:
  careful:
    llm: gateway
    model: other-model
    systemPrompt: Be careful.
`;

function profile(extra = "", name = "sre"): string {
  return `
llms:
  gateway: { baseUrl: http://gateway:4000/v1 }
mcpServers:
  kubernetes: { url: http://k8s:8080/mcp }
profiles:
  ${name}:
    default: true
    llm: gateway
    model: some-model
    systemPrompt: Hello
${extra}`;
}

/** A profile with this setting for the tool `t`. */
const toolConfig = (setting: string) => profile(`    mcpServers: { kubernetes: { tools: { t: ${setting} } } }`);

/** A profile with this policy for file edits. */
const editConfig = (setting: string) =>
  profile(`    mcpServers: { kubernetes: { fileEdits: ${setting} } }`).replace("url: http://k8s:8080/mcp", "url: http://k8s:8080/mcp, fileEdits: { read: r, write: w }");

function server(fields: string): string {
  return `mcpServers:\n  k8s: { url: http://k8s/mcp, ${fields} }`;
}

describe("parseProfilesConfig", () => {
  it("reads LLM connections, MCP servers with every kind of auth, and profiles", () => {
    const config = parseProfilesConfig(FULL, ENV);

    expect(config.llms.get("gateway")).toEqual({ name: "gateway", baseUrl: "http://gateway.ai:4000/v1", apiKey: "llm-secret" });
    expect([...config.mcpServers.values()].map((s) => s.auth)).toEqual([
      { type: "none" },
      { type: "bearer", token: "k8s-secret" },
      { type: "headers", headers: { "X-Api-Key": "k8s-secret", Authorization: "Basic llm-secret" } },
      {
        type: "oauth",
        credentials: { tokenUrl: "https://idp.example.com/token", clientId: "hermano", clientSecret: "oauth-secret", scope: "mcp" },
      },
    ]);
    expect(config.profiles.get("sre")).toEqual({
      name: "sre",
      isDefault: true,
      llm: "gateway",
      model: "some-model",
      contextLimit: 200_000,
      systemPrompt: "You look after a homelab cluster...",
      defaultPolicy: "allow",
      mcpServers: new Map([
        ["kubernetes", { pods_list: "allow", pods_exec: "deny" }],
        ["grafana", {}],
      ]),
      fileEdits: new Map(),
    });
  });

  it("assumes a context limit of 128,000 tokens in a profile without one", () => {
    expect(parseProfilesConfig(FULL, ENV).profiles.get("careful")?.contextLimit).toBe(128_000);
  });

  it("asks before every tool in a profile without a defaultPolicy", () => {
    expect(parseProfilesConfig(FULL, ENV).profiles.get("careful")?.defaultPolicy).toBe("ask");
  });

  it("accepts an empty file, and LLMs and MCP servers without any profile", () => {
    expect(parseProfilesConfig("", {}).profiles.size).toBe(0);
    expect(parseProfilesConfig("# nothing yet\nprofiles:\n", {}).profiles.size).toBe(0);
    expect(parseProfilesConfig("mcpServers:\n  k8s: { url: http://k8s/mcp }", {}).mcpServers.size).toBe(1);
  });

  it("takes variables literally, whatever characters they hold", () => {
    const token = `a: "b" #{c}, 'd' \${LLM_API_KEY}`;
    const config = parseProfilesConfig(server("bearerToken: ${T}"), { T: `${token}\n` });
    expect(config.mcpServers.get("k8s")?.auth).toEqual({ type: "bearer", token });
  });

  it("leaves system prompts and comments alone, so they can contain shell syntax", () => {
    const config = parseProfilesConfig(profile().replace("Hello", "Run kubectl -n ${NAMESPACE}  # ${NOPE}"), {});
    expect(config.profiles.get("sre")?.systemPrompt).toBe("Run kubectl -n ${NAMESPACE}");
  });

  it.each([
    ["invalid YAML", "profiles: [", /invalid YAML.*line 1/],
    ["a duplicate key", "llms: {}\nllms: {}", /invalid YAML.*line 2/],
    ["a file that isn't a mapping", "- a\n- b", /expected.*(object|record)/i],
    ["an unknown top-level key", "llm: {}", /unknown key "llm"/],
    ["an unknown nested key", server("bearer: x"), /mcpServers\.k8s: unknown key "bearer"/],
    ["an unknown key without a value", "llms:\nnope:", /unknown key without a value/],
    ["an unknown key in a profile", profile("    temperature: 1"), /profiles\.sre: unknown key "temperature"/],
    ["an unset variable", server("bearerToken: ${NOPE}"), /mcpServers\.k8s\.bearerToken:.*NOPE is not set/],
    ["an empty variable", server("bearerToken: ${EMPTY}"), /EMPTY is not set/],
    ["an unsupported reference", 'mcpServers: { k8s: { url: http://k8s/mcp, bearerToken: "${A:-b}" } }', /bearerToken:.*\$\{NAME\}/],
    ["an undefined LLM", profile().replace("llm: gateway", "llm: nope"), /profiles\.sre\.llm:.*"nope"/],
    ["an LLM named like an object property", profile().replace("llm: gateway", "llm: constructor"), /profiles\.sre\.llm:.*"constructor"/],
    ["an undefined MCP server", profile("    mcpServers: { nope: {} }"), /profiles\.sre\.mcpServers:.*"nope"/],
    ["an unknown policy", profile("    defaultPolicy: always"), /profiles\.sre\.defaultPolicy/],
    ["an unknown tool policy", profile("    mcpServers: { kubernetes: { tools: { a: maybe } } }"), /kubernetes\.tools\.a/],
    ["a rule outside a list", toolConfig("{ when: { a: b }, policy: allow }"), /tools\.t: must be allow, ask or deny, or a list of rules/],
    ["an empty list of rules", toolConfig("[]"), /tools\.t: add at least one rule/],
    ["a rule that is only a policy", toolConfig("[allow]"), /tools\.t\.0: /],
    ["a rule without conditions", toolConfig("[{ policy: allow }]"), /tools\.t\.0\.when: /],
    ["a rule with empty conditions", toolConfig("[{ when: {}, policy: allow }]"), /tools\.t\.0\.when: add at least one argument/],
    ["a rule without a policy", toolConfig("[{ when: { a: b } }]"), /tools\.t\.0\.policy: /],
    ["a rule with an unknown policy", toolConfig("[{ when: { a: b }, policy: allow }, { when: { a: c }, policy: maybe }]"), /tools\.t\.1\.policy: /],
    ["an unknown key in a rule", toolConfig("[{ when: { a: b }, policy: allow, unless: { c: d } }]"), /tools\.t\.0: unknown key "unless"/],
    ["a list as a pattern", toolConfig("[{ when: { a: [b] }, policy: allow }]"), /when\.a: must be a string, number or boolean/],
    ["a pattern without a value", toolConfig("[{ when: { a: }, policy: allow }]"), /when\.a: must be a string, number or boolean/],
    ["a number that can't be held exactly", toolConfig("[{ when: { a: 9007199254740993 }, policy: allow }]"), /when\.a: quote/],
    ["a padded argument name", toolConfig('[{ when: { " a": b }, policy: allow }]'), /when\. a: .*spaces/],
    ["an argument name that would be lost", toolConfig("[{ when: { a: b, __proto__: c }, policy: allow }]"), /tools\.t\.0\.when: __proto__ can't/],
    ["an unset variable in a rule", toolConfig("[{ when: { a: '${NOPE}' }, policy: allow }]"), /when\.a:.*NOPE is not set/],
    ["a profile without a model", profile().replace("    model: some-model\n", ""), /profiles\.sre\.model/],
    ["no default profile", profile().replace("default: true", "default: false"), /exactly one.*default.*none/],
    ["two default profiles", FULL.replace("  careful:", "  careful:\n    default: true"), /exactly one.*default.*sre, careful/],
    ["two kinds of auth", server("bearerToken: a, headers: { X-A: b }"), /mcpServers\.k8s:.*only one of/],
    ["incomplete OAuth", server("oauth: { tokenUrl: http://idp/token, clientId: a }"), /oauth\.clientSecret/],
    ["a URL that isn't http", server("").replace("http://k8s", "ftp://k8s"), /mcpServers\.k8s\.url/],
    ["a URL with credentials", server("").replace("http://k8s", "http://me:hunter2@k8s"), /mcpServers\.k8s\.url:.*credentials/],
    ["a padded name", 'mcpServers: { " k8s ": { url: http://k8s/mcp } }', /mcpServers\. k8s :.*spaces/],
    ["a padded tool name", profile('    mcpServers: { kubernetes: { tools: { " a": deny } } }'), /tools\. a:.*spaces/],
    ["file edits without the tool to write with", server("fileEdits: { read: r }"), /k8s\.fileEdits\.write: /],
    ["a policy for file edits on a server without them", profile("    mcpServers: { kubernetes: { fileEdits: allow } }"), /sre\.mcpServers\.kubernetes\.fileEdits: needs mcpServers\.kubernetes\.fileEdits/],
    ["a rule for file edits about the content", editConfig("[{ when: { Content: a }, policy: deny }]"), /kubernetes\.fileEdits\.0: .*can't name content or sha/],
    ["a rule for file edits about the SHA", editConfig("[{ when: { path: a, sha: b }, policy: allow }]"), /kubernetes\.fileEdits\.0: .*can't name content or sha/],
    ["an unknown policy for file edits", editConfig("maybe"), /kubernetes\.fileEdits: must be allow, ask or deny, or a list of rules/],
    ["a reference in a key", "mcpServers:\n  ${LLM_API_KEY}: { url: http://k8s/mcp }", /mcpServers: \$\{LLM_API_KEY\}.*key/],
    ["an undefined alias", "llms: {}\nmcpServers: *nope", /invalid YAML.*line 2/],
    ["a context limit that is too small", profile("    contextLimit: 128"), /profiles\.sre\.contextLimit: must be at least 4000 tokens/],
    ["a context limit that isn't a whole number", profile("    contextLimit: 128k"), /profiles\.sre\.contextLimit: must be a whole number of tokens/],
    ["an invalid header name", server('headers: { "X A": b }'), /headers.*header name/],
  ])("rejects %s, naming the problem", (_label, yaml, message) => {
    expect(() => parseProfilesConfig(yaml, { ...ENV, EMPTY: "" })).toThrow(message);
  });

  it("reads rules by argument, next to plain policies", () => {
    const yaml = profile(`    mcpServers:
      kubernetes:
        tools:
          list: allow
          delete:
            - { when: { owner: "\${OWNER}", kind: Job, count: 3, force: false }, policy: allow }
            - { when: { kind: "*", note: "x inline-secret" }, policy: ask }`).replace("url: http://k8s:8080/mcp", "url: http://k8s:8080/mcp, bearerToken: inline-secret");
    expect(parseProfilesConfig(yaml, { OWNER: "me" }).profiles.get("sre")?.mcpServers.get("kubernetes")).toEqual({
      list: "allow",
      delete: [
        { when: { owner: "me", kind: "Job", count: "3", force: "false" }, shownWhen: { owner: "${OWNER}", kind: "Job", count: "3", force: "false" }, policy: "allow" },
        { when: { kind: "*", note: "x inline-secret" }, shownWhen: { kind: "*", note: "x [redacted]" }, policy: "ask" },
      ],
    });
  });

  it("reads the tools for file edits, and the policy a profile has for them", () => {
    const config = parseProfilesConfig(editConfig('[{ when: { owner: "${OWNER}", branch: "bot/*" }, policy: ask }]'), { OWNER: "me" });
    expect(config.mcpServers.get("kubernetes")?.fileEdits).toEqual({ read: "r", write: "w" });
    expect(config.profiles.get("sre")?.fileEdits).toEqual(new Map([["kubernetes", [{ when: { owner: "me", branch: "bot/*" }, shownWhen: { owner: "${OWNER}", branch: "bot/*" }, policy: "ask" }]]]));
    expect(parseProfilesConfig(server("fileEdits: { read: r, write: w }"), {}).mcpServers.get("k8s")?.fileEdits).toEqual({ read: "r", write: "w" });
  });

  it("accepts the example file", () => {
    const yaml = readFileSync(new URL("../../../../hermano.example.yaml", import.meta.url), "utf8");
    const env = { LLM_API_KEY: "a", KUBERNETES_MCP_TOKEN: "b", GRAFANA_MCP_KEY: "c", STORAGE_MCP_SECRET: "d", GITHUB_MCP_TOKEN: "e" };
    expect(parseProfilesConfig(yaml, env).profiles.get("sre")?.mcpServers.get("kubernetes")?.resources_delete).toHaveLength(2);
  });

  it("reports every problem at once", () => {
    const yaml = `${server("bearerToken: ${ONE}")}\nllms:\n  a: { baseUrl: http://a, apiKey: \${TWO} }`;
    expect(() => parseProfilesConfig(yaml, {})).toThrow(/ONE[^]*TWO/);
  });

  it("never puts a secret in the error message", () => {
    const failures: [string, Record<string, string>][] = [
      [server("bearerToken: ${T}, headers: { X-A: '${T}' }"), { T: "hunter2" }],
      [server("bearerToken: ${T}"), { T: "hunter2\nsecond" }],
      [server("").replace("http://k8s", "${T}"), { T: "hunter2" }],
      ["mcpServers:\n  k8s: { url: http://k8s/mcp, bearerToken: hunter2", {}],
      [profile().replace("llm: gateway", "llm: ${T}"), { T: "hunter2" }],
      ["${T}: 1", { T: "hunter2" }],
      [toolConfig('"${T}"'), { T: "hunter2" }],
      [toolConfig('[{ when: { a: "${T}" }, policy: "${T}" }]'), { T: "hunter2" }],
      // A missing space makes the value part of the key.
      [server("bearerToken:hunter2"), {}],
      [server("headers: { Authorization:hunter2 }"), {}],
      [server("headers: { Authorization: Bearer abc,hunter2 }"), {}],
      // Unquoted, these characters mean something else in YAML.
      ...["|", ">", "*", "}", "]", "{", "[", "!", "&", "%", "@", "`", ",", "'", '"', "#", "? "].flatMap((c): [string, Record<string, string>][] => [
        [`mcpServers:\n  k8s:\n    url: ftp://k8s\n    bearerToken: ${c}hunter2\n`, {}],
        [server(`bearerToken: ${c}hunter2`).replace("http://", "ftp://"), {}],
      ]),
    ];
    for (const [yaml, env] of failures) {
      let error: unknown;
      try {
        parseProfilesConfig(yaml, env);
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(Error);
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain("hunter2");
    }
  });

  it("describes a server's URL without resolving references or showing its query", () => {
    const urlOf = (url: string, env = {}) => parseProfilesConfig(`mcpServers:\n  a:\n    url: ${url}`, env).mcpServers.get("a");
    expect(urlOf("http://a/${KEY}/mcp", { KEY: "hunter2" })).toMatchObject({ url: "http://a/hunter2/mcp", displayUrl: "http://a/${KEY}/mcp" });
    expect(urlOf("http://a/mcp?key=hunter2")).toMatchObject({ url: "http://a/mcp?key=hunter2", displayUrl: "http://a/mcp" });
  });

  it("redacts secrets from text, whether referenced or written in the file", () => {
    const config = parseProfilesConfig(`${FULL}  \n`.replace("http://open:8080/mcp", "http://open:8080/mcp, bearerToken: inline-secret"), ENV);
    expect(config.redact("k8s-secret, inline-secret and Basic llm-secret")).toBe("${K8S_MCP_TOKEN}, [redacted] and [redacted]");
    const headers = parseProfilesConfig(server('headers: { Authorization: "Bearer inline-secret", X-Auth: "${AUTH}" }'), { AUTH: "Token env-secret" });
    expect(headers.redact("bad tokens inline-secret and env-secret")).toBe("bad tokens [redacted] and ${AUTH}");
    expect(config.redact("nothing here")).toBe("nothing here");
    // A model name is no secret, and could be an ordinary word in a tool's output.
    const model = parseProfilesConfig('llms: { a: { baseUrl: "http://a.test" } }\nprofiles: { p: { default: true, llm: a, model: "${MODEL}", systemPrompt: p } }', { MODEL: "large" });
    expect(model.redact("a large file")).toBe("a large file");
  });

  it("only treats what may be a credential as a secret", () => {
    const { redact } = parseProfilesConfig(
      `
llms: { a: { baseUrl: "\${LLM_URL}", apiKey: llm-key } }
mcpServers:
  loki: { url: "http://\${HOST}/mcp", headers: { X-Scope-OrgID: "\${TENANT}", X-Shard: "1", X-Team: homelab, X-Custom: a81fk20dk3js9, X-Session-Token: tok } }
  idp: { url: "http://b.test/\${PATH_KEY}/\${REGION}/mcp", oauth: { tokenUrl: "http://\${HOST}/token", clientId: "\${CLIENT}", clientSecret: s3, scope: "\${SCOPE}" } }
  whole: { url: "\${WHOLE_URL}" }
`,
      { LLM_URL: "http://gateway:4000/v1", HOST: "k8s:8080", TENANT: "production", PATH_KEY: "abc", REGION: "west", CLIENT: "hermano", SCOPE: "mcp", WHOLE_URL: "http://hooks.test/services/T0ab12cd34" },
    );
    const ordinary = "http://gateway:4000/v1 v1 k8s:8080 production 1 100 homelab west hermano mcp http://hooks.test/services";
    expect(redact(ordinary)).toBe(ordinary);
    expect(redact("a81fk20dk3js9, tok, s3, abc, T0ab12cd34")).toBe("[redacted], [redacted], [redacted], ${PATH_KEY}, ${WHOLE_URL}");
  });

  it("leaves out the end of a partial text that may be the start of a secret", () => {
    const { redactPartial } = parseProfilesConfig(
      `mcpServers:
  a: { url: "http://a.test", bearerToken: "abcd-1234" }
  b: { url: "http://b.test", bearerToken: "abcd-1234-long" }
  c: { url: "http://c.test", bearerToken: "xx-abcd" }
  d: { url: "http://d.test", bearerToken: 'q"uote' }`,
      {},
    );
    const cases: [string, string][] = [
      ["see", "see"],
      ["see a", "see "],
      ["see abcd-12", "see "],
      // It may still turn out to be the longer one.
      ["see abcd-1234", "see "],
      ["see abcd-1234-lo", "see "],
      ["see abcd-1234-long", "see [redacted]"],
      ["see abcd-1234, ok", "see [redacted], ok"],
      ["see abc, ok", "see abc, ok"],
      // Leaving out the start of one secret must not leave the start of another.
      ["see xx-abcd", "see "],
      ['{"k":"q\\"uo', '{"k":"'],
    ];
    for (const [partial, shown] of cases) expect(redactPartial(partial)).toBe(shown);
  });

  it("redacts a variable that a URL's query says is a credential, however short", () => {
    const redactorOf = (url: string, env: Record<string, string>) => parseProfilesConfig(`mcpServers: { a: { url: "${url}" } }`, env).redact;
    expect(redactorOf("http://a.test/mcp?token=${X}", { X: "abc" })("abc")).toBe("${X}");
    expect(redactorOf("${X}", { X: "http://a.test/mcp?mode=fast&api_key=abc" })("abc fast mcp")).toBe("${X} fast mcp");
  });

  it("redacts a secret that is escaped inside JSON", () => {
    const { redact } = parseProfilesConfig(server("bearerToken: ${T}"), { T: 'p"1\\x' });
    expect(redact(JSON.stringify({ text: 'token p"1\\x' }))).toBe('{"text":"token ${T}"}');
  });

  it("doesn't let the YAML parser warn about a value, which quotes it", () => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => parseProfilesConfig("mcpServers:\n  k8s:\n    url: http://k8s/mcp\n    bearerToken: {{hunter2}}", {})).toThrow();
      expect(emitWarning).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("HERMANO_CONFIG_FILE", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
  });

  function load(yaml: string | null) {
    const dir = mkdtempSync(join(tmpdir(), "hermano-config-"));
    dirs.push(dir);
    const file = join(dir, "hermano.yaml");
    if (yaml !== null) writeFileSync(file, yaml);
    return { file, config: () => loadConfig({ HERMANO_DATABASE_PATH: "/data/db", HERMANO_CONFIG_FILE: file, ...ENV }) };
  }

  it("is optional", () => {
    expect(loadConfig({ HERMANO_DATABASE_PATH: "/data/db" }).profiles).toBeNull();
  });

  it("loads the file it points to", () => {
    expect([...load(FULL).config().profiles!.profiles.keys()]).toEqual(["sre", "careful"]);
  });

  it("stops startup when the file is missing or invalid, naming the file", () => {
    const missing = load(null);
    expect(missing.config).toThrow(`cannot read ${missing.file}`);
    const invalid = load("nope: 1");
    expect(invalid.config).toThrow(invalid.file);
    expect(invalid.config).toThrow(/unknown key "nope"/);
  });
});
