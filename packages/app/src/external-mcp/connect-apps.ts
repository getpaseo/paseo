import type { ExternalMcpStatus } from "@getpaseo/protocol/messages";

export type ConnectAppId =
  | "claude"
  | "chatgpt"
  | "poke"
  | "grok"
  | "openclaw"
  | "claude-code"
  | "cursor"
  | "other";

/**
 * An app the "Connect an app" sheet has steps for. Apps that run in someone else's cloud reach
 * Paseo from the internet, so they need the tunnel or public URL. Apps on the owner's computer can
 * use the listener's own address.
 */
export interface ConnectApp {
  id: ConnectAppId;
  /** A product name, the same in every language. Null for "Other", which is translated. */
  name: string | null;
  reach: "internet" | "local";
  /** Whether the app signs in with OAuth, needs a token pasted into it, or may do either. */
  signIn: "oauth" | "token" | "either";
  /** Config or a command with the URL filled in, when the app is set up from text. */
  snippet?(input: { url: string; token: string | null }): string;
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

export const CONNECT_APPS: readonly ConnectApp[] = [
  { id: "claude", name: "Claude", reach: "internet", signIn: "oauth" },
  { id: "chatgpt", name: "ChatGPT", reach: "internet", signIn: "oauth" },
  { id: "poke", name: "Poke", reach: "internet", signIn: "token" },
  { id: "grok", name: "Grok Bot", reach: "internet", signIn: "token" },
  {
    id: "openclaw",
    name: "OpenClaw",
    reach: "local",
    signIn: "token",
    snippet: mcpServersJson,
  },
  {
    id: "claude-code",
    name: "Claude Code",
    reach: "local",
    signIn: "oauth",
    snippet: ({ url, token }) =>
      token
        ? `claude mcp add --transport http ${SERVER_NAME} ${url} --header "${bearer(token)}"`
        : `claude mcp add --transport http ${SERVER_NAME} ${url}`,
  },
  {
    id: "cursor",
    name: "Cursor",
    reach: "local",
    signIn: "oauth",
    snippet: mcpServersJson,
  },
  {
    id: "other",
    name: null,
    reach: "local",
    signIn: "either",
    snippet: ({ url, token }) => (token ? `${url}\n${bearer(token)}` : url),
  },
];

/**
 * The URL to give an app. Internet apps need an address outside this computer: the public URL or
 * the tunnel. Local apps prefer the owner's own public URL, which does not change, and otherwise
 * use the listener, which works without a tunnel. Null while no suitable URL is up.
 */
export function connectUrl(status: ExternalMcpStatus, app: ConnectApp): string | null {
  const listenerUrl = status.listener.url;
  if (app.reach === "internet") {
    return status.mcpUrls.find((url) => url !== listenerUrl && url.startsWith("https://")) ?? null;
  }
  if (status.publicUrl) return status.mcpUrls[0] ?? listenerUrl;
  return listenerUrl ?? status.mcpUrls[0] ?? null;
}
