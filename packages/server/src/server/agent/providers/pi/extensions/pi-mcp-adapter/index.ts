import { parseMcpToolName } from "@getpaseo/protocol/mcp-tool-name";
import type { McpToolIdentity } from "../../../../agent-sdk-types.js";
import type { PiExtension, PiExtensionToolCall, PiExtensionToolMapping } from "../contract.js";

interface ToolAndServer {
  tool: string | undefined;
  server: string | undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readToolAndServer(value: unknown): ToolAndServer | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return {
    tool: readNonEmptyString(record.tool),
    server: readNonEmptyString(record.server),
  };
}

// Covers the adapter's proxy tools (`mcp` for any server, `mcp__<server>` for one), its direct
// tools, and Pi's built-in `mcp__s__t` tools.
export const piMcpAdapter: PiExtension = {
  id: "pi-mcp-adapter",
  createSession: ({ mcpServerNames = [] } = {}) => ({
    mapToolCall(call) {
      if (call.toolName === "mcp") return mapProxyCall(call, mcpServerNames);
      const reported = readReportedTool(call);
      const proxied = [reported?.server, ...mcpServerNames].find(
        (server) => server !== undefined && call.toolName === `mcp__${server.replace(/-/g, "_")}`,
      );
      if (proxied) return mapProxyCall(call, mcpServerNames, proxied);
      if (reported && spellsTool(call.toolName, reported)) return { mcp: reported };
      if (!call.toolName.startsWith("mcp__")) return undefined;
      const mcp = parseMcpToolName(call.toolName, mcpServerNames);
      return mcp && { mcp };
    },
  }),
};

/** Result details name the server and tool that actually ran. */
function readReportedTool(call: PiExtensionToolCall): McpToolIdentity | undefined {
  if (!call.result || typeof call.result === "string") return undefined;
  const details = readToolAndServer(call.result.details);
  if (!details?.server || !details.tool) return undefined;
  return { server: details.server, tool: details.tool };
}

function spellsTool(toolName: string, { server, tool }: McpToolIdentity): boolean {
  const flatten = (value: string) => value.replace(/[^a-zA-Z0-9]+/g, "_");
  const spelled = flatten(`${server}_${tool}`);
  return flatten(toolName) === spelled || flatten(toolName) === `mcp_${spelled}`;
}

function mapProxyCall(
  call: PiExtensionToolCall,
  serverNames: readonly string[],
  proxiedServer?: string,
): PiExtensionToolMapping | undefined {
  const reported = readReportedTool(call);
  if (reported) return mapIdentifiedTool(reported);
  const args = readToolAndServer(call.args);
  if (!args?.tool) return undefined;
  const requested = readRequestedTool(args.tool, args.server, serverNames, proxiedServer);
  if (requested) return requested;
  // Without a known server the first underscore only makes a readable name, not an identity.
  const [prefix, ...rest] = args.tool.split("_");
  return prefix && rest.length > 0 ? { name: `${prefix}.${rest.join("_")}` } : undefined;
}

function mapIdentifiedTool(mcp: McpToolIdentity): PiExtensionToolMapping {
  return { name: `${mcp.server}.${mcp.tool}`, mcp };
}

function readRequestedTool(
  tool: string,
  argServer: string | undefined,
  serverNames: readonly string[],
  proxiedServer: string | undefined,
): PiExtensionToolMapping | undefined {
  const server = argServer ?? proxiedServer;
  const owners = server ? [server] : serverNames.filter((name) => tool.startsWith(`${name}_`));
  const [owner, ...others] = owners;
  if (!owner || others.length > 0) return undefined;
  const prefix = `${owner}_`;
  if (!tool.startsWith(prefix)) return mapIdentifiedTool({ server: owner, tool });
  // Given a server, the adapter takes its prefixed name or the tool's real name, which may start
  // the same way. Only the result says which this was.
  if (server) return { name: `${owner}.${tool}` };
  return mapIdentifiedTool({ server: owner, tool: tool.slice(prefix.length) });
}
