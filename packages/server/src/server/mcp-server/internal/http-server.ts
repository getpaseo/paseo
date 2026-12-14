import type { IncomingMessage, ServerResponse } from "node:http";
import express from "express";
import type { Logger } from "pino";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { DaemonPermission, McpServerAuthSettings } from "@getpaseo/protocol/messages";
import type { CredentialStore } from "./credential-store.js";

const MCP_BODY_LIMIT = "4mb";

export interface McpServerHttpDependencies {
  /** Whether the MCP Server is enabled and accepting requests. */
  isEnabled(): boolean;
  credentials: CredentialStore;
  /** Effective auth settings, read per request so a change applies to the next request. */
  auth(): McpServerAuthSettings;
  /** A fresh MCP server holding only the tools these permissions allow. */
  createMcpServer(permissions: readonly DaemonPermission[]): Promise<McpServer>;
  logger: Logger;
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function bearerToken(req: IncomingMessage): string | null {
  const match = /^Bearer\s+(\S+)\s*$/iu.exec(header(req, "authorization") ?? "");
  return match?.[1] ?? null;
}

type RequestAccess =
  | { kind: "granted"; permissions: readonly DaemonPermission[] }
  | { kind: "denied"; token: string | null };

/**
 * The permissions a request carries. While Bearer tokens are on, only a valid token grants
 * anything: a missing or failed token is refused and never falls back to the default permissions.
 */
function resolveAccess(req: IncomingMessage, deps: McpServerHttpDependencies): RequestAccess {
  const auth = deps.auth();
  if (!auth.bearerTokens) {
    return { kind: "granted", permissions: auth.defaultPermissions };
  }
  const token = bearerToken(req);
  const credential = token ? deps.credentials.authenticate(token) : null;
  if (!credential) {
    return { kind: "denied", token };
  }
  return { kind: "granted", permissions: credential.permissions };
}

function parseJsonBody(
  parser: express.RequestHandler,
  req: express.Request,
  res: express.Response,
): Promise<{ ok: true } | { ok: false; status: number; error: unknown }> {
  return new Promise((resolve) => {
    parser(req, res, (error?: unknown) => {
      if (!error) {
        resolve({ ok: true });
        return;
      }
      const status =
        typeof (error as { status?: unknown }).status === "number"
          ? (error as { status: number }).status
          : 500;
      resolve({ ok: false, status, error });
    });
  });
}

/**
 * Shared External MCP HTTP handler mounted on the daemon server (`/mcp`) and on the internal
 * loopback tunnel listener when a tunnel is active. Enforces enablement, Origin refusal, MCP
 * auth, POST-only method checks, and JSON parsing without delegating to outer middleware.
 */
export function createMcpServerHttpHandler(
  deps: McpServerHttpDependencies,
): express.RequestHandler {
  const parseJson = express.json({ limit: MCP_BODY_LIMIT });

  const serveMcp = async (req: express.Request, res: express.Response): Promise<void> => {
    if (!deps.isEnabled()) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    // MCP clients call from servers or CLIs. A browser page must never reach /mcp, even without auth.
    if (header(req, "origin") !== undefined) {
      sendJson(res, 403, {
        error: "forbidden",
        error_description: "Browser requests are refused.",
      });
      return;
    }
    const access = resolveAccess(req, deps);
    if (access.kind === "denied") {
      res.setHeader("WWW-Authenticate", access.token ? 'Bearer error="invalid_token"' : "Bearer");
      sendJson(res, 401, {
        error: access.token ? "invalid_token" : "unauthorized",
        error_description: "Provide a valid MCP Server token from Paseo Settings.",
      });
      return;
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed" },
        id: null,
      });
      return;
    }
    if (req.body === undefined) {
      const parsed = await parseJsonBody(parseJson, req, res);
      if (!parsed.ok) {
        if (parsed.status >= 500)
          deps.logger.error({ err: parsed.error }, "MCP Server request failed");
        if (!res.headersSent) {
          sendJson(res, parsed.status, {
            error: parsed.status >= 500 ? "server_error" : "invalid_request",
          });
        }
        return;
      }
    }
    let handler: ReturnType<typeof createMcpHandler> | null = null;
    try {
      const server = await deps.createMcpServer(access.permissions);
      handler = createMcpHandler(() => server, {
        legacy: "stateless",
        onerror: (err: Error) => deps.logger.warn({ err }, "MCP Server transport error"),
      });
      await toNodeHandler(handler)(req, res, req.body);
    } catch (err) {
      deps.logger.error({ err }, "MCP Server request failed");
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP server error" },
          id: null,
        });
      }
    } finally {
      await handler?.close();
    }
  };

  return (req, res) => {
    void serveMcp(req, res);
  };
}

/**
 * Isolated HTTP app for an active tunnel. Serves only `/mcp` through the shared handler and
 * returns JSON 404 for every other path — never Web UI, `/ws`, `/api/*`, or `/_internal/*`.
 */
export function createMcpServerTunnelListener(mcpHandler: express.RequestHandler): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.all("/mcp", mcpHandler);
  app.use((_req, res) => {
    sendJson(res, 404, { error: "not_found" });
  });
  return app;
}
