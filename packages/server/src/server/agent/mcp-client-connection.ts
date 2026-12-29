import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig } from "./agent-sdk-types.js";
import type { PaseoToolResult } from "./tools/types.js";
import type { LaunchWrap } from "../../utils/launch-wrap.js";

export type McpClientTool = Pick<Tool, "name" | "description" | "inputSchema">;

/**
 * A live MCP client connection that Paseo hosts on behalf of one agent, for providers whose
 * native MCP support cannot be scoped to a single session.
 */
export interface McpClientConnection {
  readonly tools: readonly McpClientTool[];
  /** Server instructions from the initialize result, when the server sends them. */
  readonly instructions: string | undefined;
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<PaseoToolResult>;
  close(): Promise<void>;
}

export interface ConnectMcpServerInput {
  config: McpServerConfig;
  /** Working directory for a stdio server. */
  cwd: string;
  /** Complete environment for a stdio server; the server's own `env` overlays it. */
  env: NodeJS.ProcessEnv;
  /** Start a stdio server as `[...wrap, command, ...args]`. */
  wrap?: LaunchWrap;
  clientName: string;
}

export async function connectMcpServer(input: ConnectMcpServerInput): Promise<McpClientConnection> {
  // Imported here so the MCP SDK loads with the first connection, not with the daemon.
  const { openSdkConnection } = await import("./mcp-client-sdk-connection.js");
  return openSdkConnection(input);
}
