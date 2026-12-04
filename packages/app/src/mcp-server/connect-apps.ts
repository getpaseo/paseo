import type { McpServerAuthSettings, McpServerStatus } from "@getpaseo/protocol/messages";

export type ConnectAppId =
  | "claude"
  | "chatgpt"
  | "poke"
  | "grok"
  | "openclaw"
  | "claude-code"
  | "cursor"
  | "other";

export type ConnectGuideMode = "oauth" | "token" | "none" | "oauth-required";

/**
 * An app the Setup guides sheet has steps for. Apps that run in someone else's cloud reach Paseo
 * from the internet, so they need the tunnel or public URL. Apps on the owner's computer can use
 * the listener's own address.
 */
export interface ConnectApp {
  id: ConnectAppId;
  /** A product name, the same in every language. Null for "Other", which is translated. */
  name: string | null;
  reach: "internet" | "local";
  /** Whether the client also supports a static Bearer token when OAuth is turned off. */
  supportsToken: boolean;
  /** Config or command with the URL (and optional token) filled in, when configured via text. */
  snippet?(input: { url: string; token: string | null; mode: ConnectGuideMode }): string;
}

const SERVER_NAME = "paseo";

function bearer(token: string): string {
  return `Authorization: Bearer ${token}`;
}

/** The `mcpServers` config file shape several MCP apps read. */
function mcpServersJson({ url, token }: { url: string; token: string | null }): string {
  const server = token ? { url, headers: { Authorization: `Bearer ${token}` } } : { url };
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: server } }, null, 2);
}

function openClawCommand({
  url,
  token,
  mode,
}: {
  url: string;
  token: string | null;
  mode: ConnectGuideMode;
}): string {
  const entry: Record<string, unknown> = {
    url,
    transport: "streamable-http",
  };
  if (mode === "oauth") {
    entry.auth = "oauth";
  } else if (token) {
    entry.headers = { Authorization: `Bearer ${token}` };
  }
  return `openclaw mcp set ${SERVER_NAME} '${JSON.stringify(entry)}'`;
}

export const CONNECT_APPS: readonly ConnectApp[] = [
  { id: "claude", name: "Claude", reach: "internet", supportsToken: false },
  { id: "chatgpt", name: "ChatGPT", reach: "internet", supportsToken: false },
  { id: "poke", name: "Poke", reach: "internet", supportsToken: true },
  { id: "grok", name: "Grok Bot", reach: "internet", supportsToken: true },
  {
    id: "openclaw",
    name: "OpenClaw",
    reach: "local",
    supportsToken: true,
    snippet: openClawCommand,
  },
  {
    id: "claude-code",
    name: "Claude Code",
    reach: "local",
    supportsToken: true,
    snippet: ({ url, token }) =>
      token
        ? `claude mcp add --transport http ${SERVER_NAME} ${url} --header "${bearer(token)}"`
        : `claude mcp add --transport http ${SERVER_NAME} ${url}`,
  },
  {
    id: "cursor",
    name: "Cursor",
    reach: "local",
    supportsToken: true,
    snippet: mcpServersJson,
  },
  {
    id: "other",
    name: null,
    reach: "local",
    supportsToken: true,
    snippet: ({ url, token }) => (token ? `${url}\n${bearer(token)}` : url),
  },
];

/** Picks which guide mode matches the server's active authentication toggles. */
export function resolveGuideMode(auth: McpServerAuthSettings, app: ConnectApp): ConnectGuideMode {
  if (!auth.oauth && !auth.bearerTokens) return "none";
  if (auth.oauth) return "oauth";
  return app.supportsToken ? "token" : "oauth-required";
}

/**
 * The URL to give an app. Internet apps need an address outside this computer: the public URL or
 * the tunnel. Local apps prefer the owner's own public URL, which does not change, and otherwise
 * use the listener, which works without a tunnel. Null while no suitable URL is up.
 */
export function connectUrl(status: McpServerStatus, app: ConnectApp): string | null {
  const listenerUrl = status.listener.url;
  if (app.reach === "internet") {
    return status.mcpUrls.find((url) => url !== listenerUrl && url.startsWith("https://")) ?? null;
  }
  if (status.publicUrl) return status.mcpUrls[0] ?? listenerUrl;
  return listenerUrl ?? status.mcpUrls[0] ?? null;
}
