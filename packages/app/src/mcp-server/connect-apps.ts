import type { McpServerStatus } from "@getpaseo/protocol/messages";
import { localMcpUrl } from "./presentation";

export type ConnectAppId = "claude-code" | "codex" | "cursor" | "openclaw" | "other";

/** Whether the app sends a token. With tokens off, the server ignores tokens. */
export type ConnectGuideMode = "token" | "none";

/**
 * Text the owner copies into an app: a terminal command or a config file entry. It carries the
 * MCP URL and, while tokens are on, the token the owner just created.
 */
export interface ConnectSnippet {
  kind: "command" | "config";
  text(input: { url: string; token: string | null }): string;
}

/** An MCP client the Setup guides sheet has steps for. */
export interface ConnectApp {
  id: ConnectAppId;
  /** A product name, the same in every language. Null for "Other", which is translated. */
  name: string | null;
  snippet?: ConnectSnippet;
}

const SERVER_NAME = "paseo";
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

function authorization(token: string): string {
  return `Authorization: Bearer ${token}`;
}

export const CONNECT_APPS: readonly ConnectApp[] = [
  {
    id: "claude-code",
    name: "Claude Code",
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
    snippet: {
      kind: "command",
      // Codex reads the token from an environment variable, so it never lands in config.toml.
      text: ({ url, token }) => {
        const add = `codex mcp add ${SERVER_NAME} --url ${shellWord(url)}`;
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
    snippet: {
      kind: "command",
      text: ({ url, token }) => {
        const entry: Record<string, unknown> = { url, transport: "streamable-http" };
        if (token) entry.headers = { Authorization: `Bearer ${token}` };
        return `openclaw mcp set ${SERVER_NAME} ${shellWord(JSON.stringify(entry))}`;
      },
    },
  },
  { id: "other", name: null },
];

export function guideMode(status: McpServerStatus): ConnectGuideMode {
  return status.auth.bearerTokens ? "token" : "none";
}

/**
 * The snippet text to show. While tokens are on and the owner has not created one yet, the token
 * position shows a placeholder so the shape of the command is visible.
 */
export function snippetText(
  app: ConnectApp,
  input: { url: string; mode: ConnectGuideMode; token: string | null },
): string | null {
  if (!app.snippet) return null;
  const token = input.mode === "token" ? (input.token ?? TOKEN_PLACEHOLDER) : null;
  return app.snippet.text({ url: input.url, token });
}

/**
 * The URL to give an app. The owner's own public URL comes first because it does not change.
 * Otherwise the daemon's local URL, which works without a tunnel. Null while no URL is up.
 */
export function connectUrl(status: McpServerStatus): string | null {
  if (status.mcpUrls.length === 0) return null;
  if (status.publicUrl) return status.mcpUrls[0] ?? null;
  return localMcpUrl(status) ?? status.mcpUrls[0] ?? null;
}
