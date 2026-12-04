const slug = (value: string, limit: number) => value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, limit) || "tool";

export const MCP_TOOL_PREFIX = "mcp__";

function mcpToolPrefix(serverId: string): string {
  return `${MCP_TOOL_PREFIX}${slug(serverId, 16)}__`;
}

/** Stable provider-safe names; original names remain the remote protocol keys. */
export function mcpToolName(serverId: string, toolName: string): string {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify([serverId, toolName])) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193);
  }
  return `${mcpToolPrefix(serverId)}${slug(toolName, 28)}_${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
