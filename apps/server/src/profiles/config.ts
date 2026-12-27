import { readFileSync } from "node:fs";
import { LineCounter, parseDocument, visit } from "yaml";
import { z } from "zod";
import type { ToolPolicy } from "@hermano/shared";
import type { OAuthClientCredentials } from "../mcp/oauth.js";

/** An OpenAI-compatible LLM endpoint. */
export interface LlmConfig {
  name: string;
  baseUrl: string;
  apiKey: string | undefined;
}

export type McpServerAuth =
  | { type: "none" }
  | { type: "bearer"; token: string }
  | { type: "headers"; headers: Record<string, string> }
  | { type: "oauth"; credentials: OAuthClientCredentials };

/** An MCP server reached over Streamable HTTP. */
export interface McpServerConfig {
  name: string;
  url: string;
  /** The URL as written in the file, without its query: safe to show, as references aren't resolved. */
  displayUrl: string;
  auth: McpServerAuth;
  /** The server's own tools that Hermano makes exact edits of files with (see run/edit.ts), if it is to offer that. */
  fileEdits?: FileEditTools | undefined;
}

/** Names of an MCP server's tools that read and write a file, taking the arguments of the GitHub MCP server. */
export interface FileEditTools {
  read: string;
  write: string;
}

/** A policy for the calls of a tool whose arguments match. */
export interface ArgumentRule {
  /** The pattern each of these arguments has to match (see callPolicy). May hold the value of a variable: never show it. */
  when: Record<string, string>;
  /** The same as written in the file, without its credentials: safe to show. */
  shownWhen: Record<string, string>;
  policy: ToolPolicy;
}

/** One policy for every call of a tool, or rules of which the first that matches a call applies. */
export type ToolSetting = ToolPolicy | ArgumentRule[];

export interface ProfileConfig {
  name: string;
  isDefault: boolean;
  /** Name of an entry in ProfilesConfig.llms. */
  llm: string;
  model: string;
  /** The size of the model's context window, in tokens. */
  contextLimit: number;
  systemPrompt: string;
  defaultPolicy: ToolPolicy;
  /** The MCP servers it uses, by name, each with the per-tool exceptions to defaultPolicy. */
  mcpServers: Map<string, Record<string, ToolSetting>>;
  /** What applies to exact edits of files instead of the setting of the tool that writes them, by server (see editSetting). */
  fileEdits: Map<string, ToolSetting>;
}

/** The parsed config file. Holds secrets: never log it or return it from the API. */
export interface ProfilesConfig {
  llms: Map<string, LlmConfig>;
  mcpServers: Map<string, McpServerConfig>;
  profiles: Map<string, ProfileConfig>;
  /** Replaces every configured value that is, or may well be, a credential in a text that came from elsewhere, e.g. an error message. */
  redact: (text: string) => string;
  /** The same for a text that is still being written: an end that may turn out to be the start of a secret is left out. */
  redactPartial: (text: string) => string;
  /** The same for names, which stop working when changed: only replaces values that look like a credential, not ordinary words that someone set as one. */
  redactName: (text: string) => string;
}

/** The name of the default profile; null when no profiles are defined. */
export function defaultProfileName(config: ProfilesConfig | null): string | null {
  return [...(config?.profiles.values() ?? [])].find((profile) => profile.isDefault)?.name ?? null;
}

/** Uppercase first, as that also turns the few letters into ASCII that only look different in lowercase, such as "ſ". */
export const foldCase = (name: string) => name.toUpperCase().toLowerCase();

/** Whether the conditions of a rule name an argument that an edit of a file only has once the file has been read. */
export const namesUnknownArgument = (when: Record<string, string>) => Object.keys(when).some((name) => ["content", "sha"].includes(foldCase(name)));

const DEFAULT_CONTEXT_LIMIT = 128_000;
/** With less, there is hardly room for more than the base prompt and the built-in tools. */
const MIN_CONTEXT_LIMIT = 4_000;

const policySchema = z.enum(["allow", "ask", "deny"]);
const text = z.string().trim().min(1, "must not be empty");
const httpUrl = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const url = URL.canParse(value) ? new URL(value) : null;
    if (!url || !/^https?:$/.test(url.protocol)) ctx.addIssue({ code: "custom", message: "must be an http(s) URL" });
    else if (url.username || url.password) ctx.addIssue({ code: "custom", message: "must not contain credentials" });
  });
// Checked here because fetch's own error for an invalid header value quotes the value.
const headerValue = z.string().min(1, "must not be empty").regex(/^[\t\x20-\x7e\x80-\xff]*$/, "contains characters that can't be sent in an HTTP header");
const headerName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, "not a valid header name");

const entryName = z.string().regex(/^\S(.*\S)?$/, "a name must not be empty or start or end with spaces");

/** A mapping by name. An empty section (`profiles:` with nothing under it) is null in YAML, and means none. */
function named<T extends z.ZodType>(entry: T) {
  return z.record(entryName, entry).nullish().transform((v) => v ?? {});
}

/** Unquoted, YAML reads some values as a number or boolean; they are compared as text. A number it can't hold exactly would become a different one. */
const argumentPattern = z
  .union([z.string(), z.number(), z.boolean()], "must be a string, number or boolean")
  .refine((v) => typeof v !== "number" || !Number.isInteger(v) || Number.isSafeInteger(v), "quote a number this large")
  .transform(String);
const argumentRule = z.strictObject({
  when: z
    // A record leaves out this name without an error, and the rule would match more than it says.
    .custom((v) => !(v && typeof v === "object" && Object.hasOwn(v, "__proto__")), "__proto__ can't be used as an argument name")
    .pipe(z.record(entryName, argumentPattern).refine((v) => Object.keys(v).length > 0, "add at least one argument")),
  policy: policySchema,
});
const settingOf = <T extends z.ZodType<z.infer<typeof argumentRule>>>(rule: T) => z.union([z.enum(policySchema.options, "must be allow, ask or deny, or a list of rules"), z.array(rule).min(1, "add at least one rule")]);
const toolSetting = settingOf(argumentRule);
const editSetting = settingOf(argumentRule.refine(({ when }) => !namesUnknownArgument(when), "a rule for file edits can't name content or sha, which aren't known before the file is read"));

const fileSchema = z.strictObject({
  llms: named(z.strictObject({ baseUrl: httpUrl, apiKey: headerValue.optional() })),
  mcpServers: named(
    z
      .strictObject({
        url: httpUrl,
        bearerToken: headerValue.optional(),
        headers: z
          .record(headerName, headerValue)
          .refine((v) => Object.keys(v).length > 0, "add at least one header")
          .optional(),
        oauth: z
          .strictObject({ tokenUrl: httpUrl, clientId: text, clientSecret: text, scope: text.optional(), audience: text.optional() })
          .optional(),
        fileEdits: z.strictObject({ read: text, write: text }).optional(),
      })
      .refine((v) => [v.bearerToken, v.headers, v.oauth].filter((auth) => auth !== undefined).length <= 1, "only one of bearerToken, headers and oauth can be set"),
  ),
  profiles: named(
    z.strictObject({
      default: z.boolean().default(false),
      llm: text,
      model: text,
      contextLimit: z.int("must be a whole number of tokens").min(MIN_CONTEXT_LIMIT, `must be at least ${MIN_CONTEXT_LIMIT} tokens`).default(DEFAULT_CONTEXT_LIMIT),
      systemPrompt: text,
      defaultPolicy: policySchema.default("ask"),
      mcpServers: named(
        z
          .strictObject({ tools: named(toolSetting), fileEdits: editSetting.optional() })
          .nullable()
          .transform((v) => v ?? { tools: {} }),
      ),
    }),
  ),
});

/**
 * A `${NAME}` reference is swapped for a marker of the same length before the YAML is
 * parsed and resolved only afterwards. Unquoted braces would otherwise end a value inside
 * `{ ... }`, and a variable's value can never be mistaken for YAML.
 */
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const MARKER = /\uE000\uE000([A-Za-z_][A-Za-z0-9_]*)\uE001/g;
const markReferences = (yaml: string) => yaml.replace(REFERENCE, "\uE000\uE000$1\uE001");
const unmarkReferences = (value: string) => value.replace(MARKER, "${$1}");

/** A rule before its references are resolved. */
type RawRule = { when: Record<string, unknown> };
type Path = (string | number)[];
/** Gets each string of a YAML tree with its path; a mapping's key comes with the path of that mapping. */
type StringMapper = (value: string, path: Path, kind: "key" | "value") => string;

/** Rebuilds a parsed YAML tree with every string value and key replaced by `onString`'s result. */
function mapStrings(node: unknown, onString: StringMapper, path: Path = []): unknown {
  if (typeof node === "string") return onString(node, path, "value");
  if (Array.isArray(node)) return node.map((item, i) => mapStrings(item, onString, [...path, i]));
  if (node && typeof node === "object") {
    return Object.fromEntries(
      Object.entries(node).map(([rawKey, value]) => {
        const key = onString(rawKey, path, "key");
        return [key, mapStrings(value, onString, [...path, key])];
      }),
    );
  }
  return node;
}

/** The prompt is shown in the UI and sent to the LLM, and may well contain shell syntax: it is never a place for references. */
const isSystemPrompt = (path: Path) => path.length === 3 && path[0] === "profiles" && path[2] === "systemPrompt";

function fail(problems: string[]): never {
  throw new Error(problems.map((problem) => `  - ${problem}`).join("\n"));
}

/** A path as shown in an error. A missing space (`apiKey:secret`) turns a value into part of a key, so keys are cut off there. */
const describeKey = (key: PropertyKey) => String(key).replace(/[:=][^]*$/, "…");
const describePath = (path: PropertyKey[]) => path.map(describeKey).join(".");

function parseYaml(yaml: string): unknown {
  const lineCounter = new LineCounter();
  const invalid = (offset: number, what: string) => `invalid YAML on line ${lineCounter.linePos(offset).line}: ${what}`;
  // Warnings are off as they are printed, and quote the file.
  const doc = parseDocument(markReferences(yaml), { lineCounter, prettyErrors: false, logLevel: "error" });
  if (doc.errors.length > 0) {
    // Only the error's code: its message may quote the file, and with it a secret.
    fail(doc.errors.map((err) => invalid(err.pos[0], err.code.toLowerCase().replaceAll("_", " "))));
  }
  const unresolved: string[] = [];
  visit(doc, {
    Alias: (_key, alias) => {
      if (!alias.resolve(doc)) unresolved.push(invalid(alias.range?.[0] ?? 0, "alias without an anchor (a value starting with * must be quoted)"));
    },
  });
  if (unresolved.length > 0) fail(unresolved);
  try {
    return doc.toJS() ?? {};
  } catch {
    return fail(["invalid YAML: its aliases can't be resolved"]);
  }
}

const valueIn = (file: unknown, path: PropertyKey[]) => path.reduce<unknown>((node, key) => (node as Record<PropertyKey, unknown> | null | undefined)?.[key], file);

/** Of a tool's setting, which is a policy or a list of rules, the problems of the kind that was written. */
function settingIssues(issue: z.core.$ZodIssue, file: unknown): z.core.$ZodIssue[] {
  if (issue.code !== "invalid_union" || issue.errors.length !== 2) return [issue];
  const nested = issue.errors[Array.isArray(valueIn(file, issue.path)) ? 1 : 0]!;
  return nested.map((inner) => ({ ...inner, path: [...issue.path, ...inner.path] }));
}

function describeIssue(issue: z.core.$ZodIssue, file: unknown): string {
  const valueAt = (path: PropertyKey[]) => valueIn(file, path);
  // An unquoted comma inside `{ ... }` turns the rest of a value into a key without a value, so such a key isn't quoted.
  if (issue.path[2] === "headers" && issue.path.length === 4 && valueAt(issue.path) === null) {
    return `${describePath(issue.path.slice(0, 3))}: a header without a value (quote values that contain a comma)`;
  }
  const where = issue.path.length > 0 ? `${describePath(issue.path)}: ` : "";
  if (issue.code === "unrecognized_keys") {
    const describe = (key: string) => (valueAt([...issue.path, key]) === null ? "without a value (quote values that contain a comma)" : `"${describeKey(key)}"`);
    return `${where}unknown key ${issue.keys.map(describe).join(", ")}`;
  }
  if (issue.code === "invalid_key") return `${where}${issue.issues.map((i) => i.message).join(", ")}`;
  return `${where}${issue.message}`;
}

/** Names of headers and variables that say their value is a credential. */
const CREDENTIAL_NAME = /auth|key|token|secret|passw|credential|cookie|signature|jwt|session/i;

/** Whether a value that nothing marks as a credential could be one: long, or of some length with digits or mixed case. */
export function mayBeCredential(value: string, minLength = 8): boolean {
  return value.length >= 20 || (value.length >= minLength && (/\d/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value))));
}

/** Whether a header's value is redacted. Most headers other than credentials hold ordinary words, such as a tenant, that a tool's output may well contain. */
function isSecretHeader(name: string, value: string): boolean {
  return CREDENTIAL_NAME.test(name) || mayBeCredential(value, 12);
}

/** The parts of a variable's value that may be a credential, given the part of the URL before it. The scheme and host never are. */
function secretsInUrl(variable: string, value: string, before: string): string[] {
  const parameterBefore = /[?&]([^=&]*)=[^&]*$/.exec(before)?.[1] ?? "";
  const afterHost = /^[a-z]+:\/\/[^/?#]*[/?#]/i.test(before);
  if (afterHost && (CREDENTIAL_NAME.test(variable) || CREDENTIAL_NAME.test(parameterBefore) || mayBeCredential(value))) return [value];
  const [, rest = ""] = afterHost ? [value, value] : /^(?:[a-z]+:\/\/)?[^/?#]*(.*)$/is.exec(value)!;
  return rest
    .split(/[/?#&]/)
    .map((part) => /^([^=]*)=(.*)$/s.exec(part) ?? [part, "", part])
    .filter(([, name, part]) => part && (CREDENTIAL_NAME.test(name!) || mayBeCredential(part)))
    .map(([, , part]) => part!);
}

/** What to redact of a variable's value, given the setting it is used in. */
function secretsOf(variable: string, value: string, path: Path, before: string): string[] {
  const [section, , field, header] = path;
  if (section === "profiles") return [];
  const setting = path.at(-1);
  if (setting === "apiKey" || setting === "bearerToken" || setting === "clientSecret") return [value];
  if (setting === "url" || setting === "baseUrl" || setting === "tokenUrl") return secretsInUrl(variable, value, before);
  if (field === "headers") return CREDENTIAL_NAME.test(variable) || isSecretHeader(String(header), value) ? [value] : [];
  return [];
}

/** A secret can also turn up escaped, inside JSON. */
function withEscaped(replacements: Map<string, string>): Map<string, string> {
  return new Map([...replacements, ...[...replacements].map(([value, replacement]) => [JSON.stringify(value).slice(1, -1), replacement] as const)]);
}

function createPartialRedactor(secrets: string[], redact: (text: string) => string): (text: string) => string {
  /** Where a secret starts of which the text only has the first part; the text's length if there is none. */
  const cutOff = (text: string) => {
    let start = text.length;
    for (const secret of secrets) {
      for (let length = Math.min(secret.length - 1, text.length); length > text.length - start; length--) {
        if (text.endsWith(secret.slice(0, length))) start = text.length - length;
      }
    }
    return start;
  };
  return (text) => {
    // Repeated, as leaving out one may cut another in two.
    for (let end = cutOff(text); end < text.length; end = cutOff(text)) text = text.slice(0, end);
    return redact(text);
  };
}

function createRedactor(plain: Map<string, string>): (text: string) => string {
  if (plain.size === 0) return (value) => value;
  const replacements = withEscaped(plain);
  // Longest first, so a secret that contains another one is replaced as a whole.
  const pattern = new RegExp(
    [...replacements.keys()]
      .sort((a, b) => b.length - a.length)
      .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|"),
    "g",
  );
  return (value) => value.replace(pattern, (match) => replacements.get(match)!);
}

/** Parses and validates the config file's content. Throws an Error listing every problem found, which never quotes a secret. */
export function parseProfilesConfig(yaml: string, env: NodeJS.ProcessEnv): ProfilesConfig {
  const tree = parseYaml(yaml);

  const problems: string[] = [];
  const references = new Map<string, string>();
  const resolved = mapStrings(tree, (value, path, kind) => {
    if (kind === "key") {
      const used = unmarkReferences(value).match(REFERENCE);
      if (used) problems.push(`${path.length > 0 ? `${describePath(path)}: ` : ""}${used.join(", ")} can't be used in a key, only in a value`);
      return unmarkReferences(value);
    }
    if (isSystemPrompt(path)) return unmarkReferences(value);
    if (value.includes("${")) problems.push(`${describePath(path)}: only plain \${NAME} variable references are supported`);
    return value.replace(MARKER, (_marker, name: string, offset: number) => {
      // Trimmed because secrets mounted from files often end in a newline.
      const variable = env[name]?.trim();
      if (!variable) {
        problems.push(`${describePath(path)}: environment variable ${name} is not set`);
        return "";
      }
      const before = value.slice(0, offset).replace(MARKER, (_, used: string) => env[used]?.trim() ?? "");
      for (const secret of secretsOf(name, variable, path, before)) references.set(secret, `\${${name}}`);
      return variable;
    });
  });
  if (problems.length > 0) fail(problems);

  const result = fileSchema.safeParse(resolved);
  if (!result.success) fail(result.error.issues.flatMap((issue) => settingIssues(issue, resolved)).map((issue) => describeIssue(issue, resolved)));
  const { llms, mcpServers, profiles } = result.data;

  const raw = mapStrings(tree, unmarkReferences) as {
    mcpServers: Record<string, { url: string }>;
    profiles: Record<string, { llm: string; mcpServers: Record<string, { tools: Record<string, RawRule[]>; fileEdits: RawRule[] }> }>;
  };
  for (const [name, profile] of Object.entries(profiles)) {
    if (!Object.hasOwn(llms, profile.llm)) problems.push(`profiles.${name}.llm: no LLM named "${raw.profiles[name]!.llm}" is defined under llms`);
    for (const [server, { fileEdits }] of Object.entries(profile.mcpServers)) {
      if (Object.hasOwn(mcpServers, server) && fileEdits && !mcpServers[server]!.fileEdits) problems.push(`profiles.${name}.mcpServers.${server}.fileEdits: needs mcpServers.${server}.fileEdits, which names the tools to read and write files with`);
      if (!Object.hasOwn(mcpServers, server)) problems.push(`profiles.${name}.mcpServers: no MCP server named "${server}" is defined under mcpServers`);
    }
  }
  const defaults = Object.keys(profiles).filter((name) => profiles[name]!.default);
  if (Object.keys(profiles).length > 0 && defaults.length !== 1) {
    problems.push(`profiles: exactly one profile must have default: true, found ${defaults.length === 0 ? "none" : defaults.join(", ")}`);
  }
  if (problems.length > 0) fail(problems);

  // Secrets written into the file directly are redacted too; a referenced one keeps its more telling replacement.
  const secrets = [
    ...Object.values(llms).map((llm) => llm.apiKey),
    ...Object.values(mcpServers).flatMap((s) => [s.bearerToken, s.oauth?.clientSecret, ...Object.entries(s.headers ?? {}).filter(([name, value]) => isSecretHeader(name, value)).map(([, value]) => value)]),
  ].filter((secret) => secret !== undefined);
  // What follows an auth scheme ("Bearer abc") is a secret of its own: a server may quote just that.
  const withCredentials = (entries: [string, string][]) =>
    entries.flatMap(([secret, replacement]) => {
      const credentials = /^\S+\s+(.+)$/.exec(secret)?.[1];
      return [[secret, replacement], ...(credentials ? [[credentials, replacement]] : [])] as [string, string][];
    });
  const replacements = [...withCredentials(secrets.map((secret) => [secret, "[redacted]"])), ...withCredentials([...references])];
  const redact = createRedactor(new Map(replacements));
  const redactPartial = createPartialRedactor([...withEscaped(new Map(replacements)).keys()], redact);
  const redactName = createRedactor(new Map(replacements.filter(([secret]) => mayBeCredential(secret))));

  const byName = <T, U>(entries: Record<string, T>, build: (entry: T, name: string) => U) =>
    new Map(Object.entries(entries).map(([name, entry]) => [name, build(entry, name)]));

  const withShown = (setting: z.infer<typeof toolSetting>, written: RawRule[]): ToolSetting => {
    if (typeof setting === "string") return setting;
    return setting.map((rule, i) => ({ ...rule, shownWhen: Object.fromEntries(Object.keys(rule.when).map((argument) => [argument, redact(String(written[i]!.when[argument]))])) }));
  };

  return {
    llms: byName(llms, (llm, name) => ({ name, baseUrl: llm.baseUrl, apiKey: llm.apiKey })),
    mcpServers: byName(mcpServers, ({ url, bearerToken, headers, oauth, fileEdits }, name) => ({
      name,
      url,
      displayUrl: raw.mcpServers[name]!.url.trim().replace(/[?#].*$/, ""),
      auth: bearerToken
        ? { type: "bearer", token: bearerToken }
        : headers
          ? { type: "headers", headers }
          : oauth
            ? { type: "oauth", credentials: oauth }
            : { type: "none" },
      fileEdits,
    })),
    profiles: byName(profiles, ({ default: isDefault, mcpServers: servers, ...profile }, name) => ({
      name,
      isDefault,
      ...profile,
      mcpServers: byName(servers, ({ tools }, server) => Object.fromEntries(Object.entries(tools).map(([tool, setting]) => [tool, withShown(setting, raw.profiles[name]!.mcpServers[server]!.tools[tool]!)]))),
      fileEdits: new Map(Object.entries(servers).flatMap(([server, { fileEdits }]) => (fileEdits ? [[server, withShown(fileEdits, raw.profiles[name]!.mcpServers[server]!.fileEdits)]] : []))),
    })),
    redact,
    redactPartial,
    redactName,
  };
}

/** Reads the file HERMANO_CONFIG_FILE points to. Any problem with it is thrown, to stop startup. */
export function loadProfilesConfig(path: string, env: NodeJS.ProcessEnv): ProfilesConfig {
  let yaml: string;
  try {
    yaml = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`Invalid HERMANO_CONFIG_FILE: cannot read ${path} (${(err as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
  try {
    return parseProfilesConfig(yaml, env);
  } catch (err) {
    throw new Error(`Invalid configuration file ${path}:\n${(err as Error).message}`);
  }
}
