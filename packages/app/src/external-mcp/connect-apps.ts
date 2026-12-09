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
 * Text the owner copies into an app: a terminal command, a config file entry, or a chat message.
 * It carries the MCP URL, so the sheet shows it instead of the bare URL.
 */
export interface ConnectSnippet {
  kind: "command" | "config" | "message";
  text(url: string): string;
}

/**
 * An app the "Connect an app" sheet has steps for. Apps that run in someone else's cloud reach
 * Paseo from the internet, so they need the tunnel or public URL. Apps on the owner's computer can
 * use the listener's own address. Every app here signs in with OAuth; "Other" may need a token.
 */
export interface ConnectApp {
  id: ConnectAppId;
  /** A product name, the same in every language. Null for "Other", which is translated. */
  name: string | null;
  reach: "internet" | "local";
  /** Whether the app may need a token because it cannot sign in. */
  offersToken: boolean;
  /** An https page that opens the app, with Paseo filled in when the app supports it. */
  open?(url: string): string;
  snippet?: ConnectSnippet;
}

const SERVER_NAME = "paseo";
const DISPLAY_NAME = "Paseo";

const encoded = encodeURIComponent;

/** Characters a POSIX shell reads literally outside quotes. */
const SHELL_SAFE = /^[A-Za-z0-9@%+=:,./_-]+$/u;

/**
 * One literal shell word. A public URL may hold `$(...)`, backticks, or quotes, and the owner
 * pastes these commands into a terminal, so anything outside the safe set is single-quoted.
 */
function shellWord(value: string): string {
  return SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export const CONNECT_APPS: readonly ConnectApp[] = [
  {
    id: "claude",
    name: "Claude",
    reach: "internet",
    offersToken: false,
    open: (url) =>
      `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encoded(DISPLAY_NAME)}&connectorUrl=${encoded(url)}`,
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    reach: "internet",
    offersToken: false,
    open: () => "https://chatgpt.com/plugins",
  },
  {
    id: "poke",
    name: "Poke",
    reach: "internet",
    offersToken: false,
    open: (url) =>
      `https://poke.com/integrations/new?name=${encoded(DISPLAY_NAME)}&url=${encoded(url)}`,
  },
  {
    id: "grok",
    name: "Grok Bot",
    reach: "internet",
    offersToken: false,
    open: () => "https://x.ai/bot",
    snippet: { kind: "message", text: (url) => `Add the MCP server ${url} and connect it.` },
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    reach: "local",
    offersToken: false,
    snippet: {
      kind: "command",
      // OpenClaw's MCP commands refuse to change its config while the Gateway runs.
      text: (url) =>
        [
          "openclaw gateway stop",
          `openclaw mcp add ${SERVER_NAME} --url ${shellWord(url)} --transport streamable-http --auth oauth`,
          `openclaw mcp login ${SERVER_NAME}`,
          "openclaw gateway start",
        ].join("\n"),
    },
  },
  {
    id: "claude-code",
    name: "Claude Code",
    reach: "local",
    offersToken: false,
    snippet: {
      kind: "command",
      text: (url) => `claude mcp add --transport http ${SERVER_NAME} ${shellWord(url)}`,
    },
  },
  {
    id: "cursor",
    name: "Cursor",
    reach: "local",
    offersToken: false,
    snippet: {
      kind: "config",
      text: (url) => JSON.stringify({ mcpServers: { [SERVER_NAME]: { url } } }, null, 2),
    },
  },
  {
    id: "other",
    name: null,
    reach: "local",
    offersToken: true,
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
