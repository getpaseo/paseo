import type { McpToolIdentity } from "./agent-types.js";

/**
 * Reads the MCP identity out of a tool name that packs server and tool together, as
 * `mcp__server__tool`, `mcp_server_tool` or `server.tool`.
 *
 * Only a configured server matches: the separators also occur inside names, so nothing else says
 * where the server ends. A name that two servers claim stays unread.
 */
export function parseMcpToolName(
  name: string,
  serverNames: readonly string[],
): McpToolIdentity | undefined {
  const matches = [...new Set(serverNames)].flatMap((server) => {
    const prefix = [`mcp__${server}__`, `mcp_${server}_`, `${server}.`].find(
      (candidate) => name.startsWith(candidate) && name.length > candidate.length,
    );
    return prefix ? [{ server, tool: name.slice(prefix.length) }] : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
}
