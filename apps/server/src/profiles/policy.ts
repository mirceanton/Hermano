import type { ToolPolicy } from "@hermano/shared";
import { foldCase, namesUnknownArgument, type ArgumentRule, type FileEditTools, type ProfileConfig, type ToolSetting } from "./config.js";

/** What is configured for a tool: the profile's exception for it if there is one, otherwise the profile's default. */
export function toolSetting(profile: ProfileConfig, serverName: string, toolName: string): ToolSetting {
  const exceptions = profile.mcpServers.get(serverName) ?? {};
  return Object.hasOwn(exceptions, toolName) ? exceptions[toolName]! : profile.defaultPolicy;
}

/**
 * What is configured for exact edits of files on a server: the profile's own setting for them if there is
 * one, otherwise that of the tool that writes the file. It applies to the arguments of the call of that tool.
 * Rules that can't be checked before the file is read deny every edit, as does a file that can never be read.
 */
export function editSetting(profile: ProfileConfig, serverName: string, tools: FileEditTools): ToolSetting {
  if (!isUsable(toolSetting(profile, serverName, tools.read))) return "deny";
  const setting = profile.fileEdits.get(serverName) ?? toolSetting(profile, serverName, tools.write);
  return typeof setting !== "string" && setting.some(({ when }) => namesUnknownArgument(when)) ? "deny" : setting;
}

/** Whether any call of a tool could be made, whatever its arguments. */
export function isUsable(setting: ToolSetting): boolean {
  return typeof setting === "string" ? setting !== "deny" : setting.some((rule) => rule.policy !== "deny");
}

/** The policy that applies to a call with these arguments: that of the first rule that matches, or `deny` if none does. */
export function callPolicy(setting: ToolSetting, args: Record<string, unknown>): ToolPolicy {
  if (typeof setting === "string") return setting;
  // Some servers ignore the case of argument names. One of them could use `Branch` where the rules have checked `branch`.
  const names = new Set(setting.flatMap((rule) => Object.keys(rule.when)));
  const folded = new Set([...names].map(foldCase));
  const checked = Object.keys(args).filter((name) => folded.has(foldCase(name)));
  if (checked.some((name) => !names.has(name)) || new Set(checked.map(foldCase)).size < checked.length) return "deny";
  return setting.find((rule) => matchesRule(rule, args))?.policy ?? "deny";
}

function matchesRule({ when }: ArgumentRule, args: Record<string, unknown>): boolean {
  const patterns = Object.entries(when);
  return (
    patterns.length > 0 &&
    patterns.every(([name, pattern]) => {
      const value = Object.hasOwn(args, name) ? args[name] : undefined;
      return (typeof value === "string" || typeof value === "number" || typeof value === "boolean") && matchesPattern(pattern, String(value));
    })
  );
}

/** Whether a text is exactly the pattern, in which each `*` stands for any characters, or none. Not a regular expression, as those can take forever on a text made for it. */
function matchesPattern(pattern: string, text: string): boolean {
  const [start, ...parts] = pattern.split("*") as [string, ...string[]];
  const end = parts.pop();
  if (end === undefined) return text === pattern;
  if (text.length < start.length + end.length || !text.startsWith(start) || !text.endsWith(end)) return false;
  const middle = text.slice(start.length, text.length - end.length);
  let position = 0;
  for (const part of parts) {
    const found = middle.indexOf(part, position);
    if (found === -1) return false;
    position = found + part.length;
  }
  return true;
}

const PERMISSION = { allow: "allowed", ask: "allowed after a person's approval", deny: "refused" } as const;

/** Why a call that the rules deny was refused, worded for the model, with what it can do instead. */
export function argumentRefusal(rules: ArgumentRule[]): string {
  const lines = rules.map(({ shownWhen, policy }) => {
    const conditions = Object.entries(shownWhen).map(([name, pattern]) => `${name} = ${JSON.stringify(pattern)}`);
    return `- ${conditions.join(" and ")}: ${PERMISSION[policy]}`;
  });
  return `this call was refused by policy because of its arguments; it was not made. The first of these rules that matches a call applies, and any other call is refused:
${lines.join("\n")}
A rule only matches if each argument it names is given, spelled exactly like this. "*" stands for any characters.`;
}
