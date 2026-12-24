import type { ToolPolicy } from "@hermano/shared";
import type { ProfileConfig } from "./config.js";

/** The policy that applies to a tool: the profile's exception for it if there is one, otherwise the profile's default. */
export function toolPolicy(profile: ProfileConfig, serverName: string, toolName: string): ToolPolicy {
  const exceptions = profile.mcpServers.get(serverName) ?? {};
  return Object.hasOwn(exceptions, toolName) ? exceptions[toolName]! : profile.defaultPolicy;
}
