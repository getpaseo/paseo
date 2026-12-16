import type { McpServerStatus } from "@getpaseo/protocol/messages";
import { localMcpUrl, mcpUrlKind } from "./presentation";

export type ConnectAppId =
  | "claude"
  | "chatgpt"
  | "poke"
  | "grok"
  | "claude-code"
  | "codex"
  | "cursor"
  | "openclaw"
  | "hermes"
  | "other";

/**
 * How the app proves who it is: a token the owner creates, a sign-in the owner approves, or
 * nothing while tokens and sign-in are both off.
 */
export type ConnectGuideMode = "token" | "signIn" | "none";

/** What the app is given: the token while tokens are on, or how it signs in otherwise. */
export interface ConnectCredential {
  url: string;
  mode: ConnectGuideMode;
  token: string | null;
}

/**
 * Text the owner copies into an app: a terminal command, a config file entry, or a chat message.
 * It carries the MCP URL and, in token mode, the token the owner just created.
 */
export interface ConnectSnippet {
  kind: "command" | "config" | "message";
  text(input: ConnectCredential): string;
}

/**
 * An MCP client the Setup guides sheet has steps for. Apps that run in someone else's cloud
 * (`reach: "internet"`) need an HTTPS address outside this computer and cannot send a token, so
 * they sign in. Apps on the owner's computer can use any MCP URL.
 */
export interface ConnectApp {
  id: ConnectAppId;
  /** A product name, the same in every language. Null for "Other", which is translated. */
  name: string | null;
  reach: "internet" | "local";
  /** An HTTPS page that opens the app, with Paseo filled in when the app supports it. */
  open?(url: string): string;
  snippet?: ConnectSnippet;
  /** The app's own documentation for adding an MCP server. */
  docsUrl?: string;
}

const SERVER_NAME = "paseo";
const DISPLAY_NAME = "Paseo";
const CODEX_TOKEN_VARIABLE = "PASEO_MCP_TOKEN";
const TOKEN_PLACEHOLDER = "<token>";

/** Characters a POSIX shell reads literally outside quotes. */
const SHELL_SAFE = /^[A-Za-z0-9@%+=:,./_-]+$/u;

/**
 * One literal shell word. A URL may hold `$(...)`, backticks, or quotes, and the owner pastes
 * these commands into a terminal, so anything outside the safe set is single-quoted.
 */
export function shellWord(value: string): string {
  return SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * One YAML scalar. A JSON string is a valid YAML double-quoted scalar, so a URL or token with
 * `:`, `#`, or quotes stays one value.
 */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

function authorization(token: string): string {
  return `Authorization: Bearer ${token}`;
}

const encoded = encodeURIComponent;

export const CONNECT_APPS: readonly ConnectApp[] = [
  {
    id: "claude",
    name: "Claude",
    docsUrl:
      "https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp",
    reach: "internet",
    open: (url) =>
      `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encoded(DISPLAY_NAME)}&connectorUrl=${encoded(url)}`,
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    docsUrl: "https://developers.openai.com/plugins/deploy/connect-chatgpt",
    reach: "internet",
    open: () => "https://chatgpt.com/plugins",
  },
  {
    id: "poke",
    name: "Poke",
    docsUrl: "https://poke.com/docs/mcp-servers",
    reach: "internet",
    open: (url) =>
      `https://poke.com/integrations/new?name=${encoded(DISPLAY_NAME)}&url=${encoded(url)}`,
  },
  {
    id: "grok",
    name: "Grok Bot",
    docsUrl: "https://docs.grok.com/grok-bot/mcp",
    reach: "internet",
    open: () => "https://x.ai/bot",
    snippet: { kind: "message", text: ({ url }) => `Add the MCP server ${url} and connect it.` },
  },
  {
    id: "claude-code",
    name: "Claude Code",
    docsUrl: "https://code.claude.com/docs/en/mcp",
    reach: "local",
    snippet: {
      kind: "command",
      text: ({ url, token }) => {
        const add = `claude mcp add --transport http ${SERVER_NAME} ${shellWord(url)}`;
        return token ? `${add} --header ${shellWord(authorization(token))}` : add;
      },
    },
  },
  {
    id: "codex",
    name: "Codex",
    docsUrl: "https://learn.chatgpt.com/docs/extend/mcp?surface=cli",
    reach: "local",
    snippet: {
      kind: "command",
      // Codex reads the token from an environment variable, so it never lands in config.toml.
      text: ({ url, mode, token }) => {
        const add = `codex mcp add ${SERVER_NAME} --url ${shellWord(url)}`;
        if (mode === "signIn") return `${add}\ncodex mcp login ${SERVER_NAME}`;
        if (!token) return add;
        return [
          `export ${CODEX_TOKEN_VARIABLE}=${shellWord(token)}`,
          `${add} --bearer-token-env-var ${CODEX_TOKEN_VARIABLE}`,
        ].join("\n");
      },
    },
  },
  {
    id: "cursor",
    name: "Cursor",
    docsUrl: "https://docs.grok.com/build/agents-window/mcp",
    reach: "local",
    snippet: {
      kind: "config",
      text: ({ url, token }) => {
        const server = token ? { url, headers: { Authorization: `Bearer ${token}` } } : { url };
        return JSON.stringify({ mcpServers: { [SERVER_NAME]: server } }, null, 2);
      },
    },
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    docsUrl: "https://docs.openclaw.ai/tools/mcp",
    reach: "local",
    snippet: {
      kind: "command",
      text: ({ url, mode, token }) => {
        if (mode === "signIn") {
          // OpenClaw's MCP commands refuse to change its config while the Gateway runs.
          return [
            "openclaw gateway stop",
            `openclaw mcp add ${SERVER_NAME} --url ${shellWord(url)} --transport streamable-http --auth oauth`,
            `openclaw mcp login ${SERVER_NAME}`,
            "openclaw gateway start",
          ].join("\n");
        }
        const entry: Record<string, unknown> = { url, transport: "streamable-http" };
        if (token) entry.headers = { Authorization: `Bearer ${token}` };
        return `openclaw mcp set ${SERVER_NAME} ${shellWord(JSON.stringify(entry))}`;
      },
    },
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    docsUrl: "https://hermesagent.com/docs/user-guide/features/mcp",
    reach: "local",
    snippet: {
      kind: "config",
      text: ({ url, mode, token }) => {
        const lines = ["mcp_servers:", `  ${SERVER_NAME}:`, `    url: ${yamlString(url)}`];
        if (token) {
          lines.push("    headers:", `      Authorization: ${yamlString(`Bearer ${token}`)}`);
        } else if (mode === "signIn") {
          lines.push("    auth: oauth");
        }
        return lines.join("\n");
      },
    },
  },
  { id: "other", name: null, reach: "local" },
];

/** What the Setup guides sheet can show for an app on this host. */
export type ConnectGuide =
  | { kind: "ready"; url: string; mode: ConnectGuideMode }
  /** MCP Server is off, so there is no URL at all. */
  | { kind: "no-url" }
  /** A cloud app needs the public URL or a tunnel. */
  | { kind: "needs-public" }
  /** A cloud app cannot send a token, and sign-in is off. */
  | { kind: "needs-sign-in" }
  /** A cloud app cannot send a token, and this host is from before sign-in. */
  | { kind: "needs-host-update" };

/**
 * How an app connects to this host. Apps on this computer send a token while tokens are on, since
 * that works in every client. Cloud apps always sign in, and need an HTTPS address that is not
 * this computer's: the owner's public URL, which does not change, or else the tunnel.
 */
export function connectGuide(
  status: McpServerStatus,
  app: ConnectApp,
  signInSupported: boolean,
): ConnectGuide {
  if (status.mcpUrls.length === 0) return { kind: "no-url" };
  const signIn = status.auth.oauth === true;
  if (app.reach === "internet") {
    if (!signInSupported) return { kind: "needs-host-update" };
    if (!signIn) return { kind: "needs-sign-in" };
    const url = publicHttpsUrl(status);
    return url ? { kind: "ready", url, mode: "signIn" } : { kind: "needs-public" };
  }
  const url = status.publicUrl
    ? (status.mcpUrls[0] ?? null)
    : (localMcpUrl(status) ?? status.mcpUrls[0] ?? null);
  if (!url) return { kind: "no-url" };
  if (status.auth.bearerTokens) return { kind: "ready", url, mode: "token" };
  return { kind: "ready", url, mode: signIn ? "signIn" : "none" };
}

function isLoopbackUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.replace(/^\[|\]$/gu, "").toLowerCase();
    return (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "127.0.0.1" ||
      hostname.startsWith("127.") ||
      hostname === "::1"
    );
  } catch {
    return true;
  }
}

function publicHttpsUrl(status: McpServerStatus): string | null {
  for (const kind of ["public", "tunnel"] as const) {
    const url = status.mcpUrls.find(
      (candidate) =>
        candidate.startsWith("https://") &&
        !isLoopbackUrl(candidate) &&
        mcpUrlKind(status, candidate) === kind,
    );
    if (url) return url;
  }
  return null;
}

/**
 * The snippet text to show. While tokens are on and the owner has not created one yet, the token
 * position shows a placeholder so the shape of the command is visible.
 */
export function snippetText(app: ConnectApp, input: ConnectCredential): string | null {
  if (!app.snippet) return null;
  const token = input.mode === "token" ? (input.token ?? TOKEN_PLACEHOLDER) : null;
  return app.snippet.text({ ...input, token });
}
