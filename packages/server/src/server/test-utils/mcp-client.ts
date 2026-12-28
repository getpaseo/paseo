import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export async function connectMcp(
  url: string,
  token?: string,
  name = "mcp-server-e2e",
): Promise<McpClient> {
  const client = new McpClient({ name, version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
    }),
  );
  return client;
}
