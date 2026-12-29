import type { IncomingMessage, ServerResponse } from "node:http";
import express from "express";
import type { Logger } from "pino";
import type { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { DaemonPermission, McpServerAuthKind } from "@getpaseo/protocol/messages";
import { ApprovalLimitError, type Approvals } from "./approvals.js";
import { CredentialLimitError, type CredentialStore } from "./credential-store.js";
import {
  authorizationQuery,
  authorizationServerMetadata,
  oauthUrlsForBase,
  protectedResourceMetadata,
  type AuthorizationRequest,
  type OAuthServer,
  type OAuthUrls,
} from "./oauth.js";
import { codePage, errorPage, sendPage, setPageSecurityHeaders, waitingPage } from "./pages.js";

const MCP_BODY_LIMIT = "4mb";
const FORM_BODY_LIMIT = "16kb";
const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const AUTHORIZE_PATH = "/oauth/authorize";
const PENDING_PATH = "/oauth/authorize/pending";
const CODE_PATH = "/oauth/authorize/code";

/** How requests get their permissions. Read per request, so a change applies to the next one. */
export interface McpServerAuth {
  /** Tokens the owner created in Paseo work. */
  bearerTokens: boolean;
  /** Apps can sign in over OAuth, and the tokens they were issued work. */
  oauth: boolean;
  /** Granted to every request while both `bearerTokens` and `oauth` are off. */
  defaultPermissions: DaemonPermission[];
}

/** Whether the sign-in server can run. It cannot while the stored signing key is damaged. */
export type OAuthAvailability =
  | { kind: "ready"; server: OAuthServer }
  | { kind: "unavailable"; reason: string };

export interface McpServerHttpDependencies {
  /** Whether the MCP Server is enabled and accepting requests. */
  isEnabled(): boolean;
  credentials: CredentialStore;
  auth(): McpServerAuth;
  oauth(): OAuthAvailability;
  approvals: Approvals;
  /** A fresh MCP server holding only the tools these permissions allow. */
  createMcpServer(permissions: readonly DaemonPermission[]): Promise<McpServer>;
  logger: Logger;
}

export interface McpServerRoutesOptions {
  /** Paths that serve MCP. */
  mcpPaths: readonly string[];
  /**
   * The origin a request reached, or null when it names an address the owner did not set up.
   * OAuth metadata and redirects name this origin, so a request cannot make the server claim
   * an address of its choosing.
   */
  origin(req: IncomingMessage): string | null;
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

function redirect(res: ServerResponse, location: string): void {
  setPageSecurityHeaders(res);
  res.statusCode = 303;
  res.setHeader("Location", location);
  res.end();
}

function bearerToken(req: IncomingMessage): string | null {
  const match = /^Bearer\s+(\S+)\s*$/iu.exec(header(req, "authorization") ?? "");
  return match?.[1] ?? null;
}

function formParams(body: unknown): URLSearchParams {
  const params = new URLSearchParams();
  if (body && typeof body === "object") {
    for (const [name, value] of Object.entries(body as Record<string, unknown>)) {
      const values = Array.isArray(value) ? value : [value];
      for (const entry of values) if (typeof entry === "string") params.append(name, entry);
    }
  }
  return params;
}

function acceptedKinds(auth: McpServerAuth): ReadonlySet<McpServerAuthKind> {
  const kinds = new Set<McpServerAuthKind>();
  if (auth.bearerTokens) kinds.add("token");
  if (auth.oauth) kinds.add("oauth");
  return kinds;
}

type RequestAccess =
  | { kind: "granted"; permissions: readonly DaemonPermission[] }
  | { kind: "denied"; token: string | null };

/**
 * The permissions a request carries. While any auth method is on, only a credential of an enabled
 * kind grants anything: a missing or refused one never falls back to the default permissions.
 */
function resolveAccess(req: IncomingMessage, deps: McpServerHttpDependencies): RequestAccess {
  const auth = deps.auth();
  const kinds = acceptedKinds(auth);
  if (kinds.size === 0) {
    return { kind: "granted", permissions: auth.defaultPermissions };
  }
  const token = bearerToken(req);
  const credential = token ? deps.credentials.authenticate(token, kinds) : null;
  if (!credential) {
    return { kind: "denied", token };
  }
  return { kind: "granted", permissions: credential.permissions };
}

function deniedDescription(auth: McpServerAuth): string {
  if (!auth.oauth) return "Provide a valid MCP Server token from Paseo Settings.";
  if (!auth.bearerTokens) return "Sign in to Paseo first.";
  return "Sign in to Paseo, or provide a valid MCP Server token from Paseo Settings.";
}

/**
 * The `WWW-Authenticate` challenge. With sign-in on, it names the protected resource metadata
 * so MCP clients find the authorization server on their own.
 */
function challenge(input: { token: string | null; auth: McpServerAuth; origin: string | null }) {
  const params: string[] = [];
  if (input.token) params.push('error="invalid_token"');
  if (input.auth.oauth && input.origin) {
    params.push(`resource_metadata="${input.origin}${PROTECTED_RESOURCE_PATH}"`);
  }
  return params.length > 0 ? `Bearer ${params.join(", ")}` : "Bearer";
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
      resolve({ ok: false, status: errorStatus(error), error });
    });
  });
}

function errorStatus(error: unknown): number {
  return typeof (error as { status?: unknown }).status === "number"
    ? (error as { status: number }).status
    : 500;
}

/**
 * The MCP Server's routes: MCP itself, OAuth discovery, registration, sign-in pages, and token
 * exchange. The daemon mounts them on its own port and on the internal tunnel listener, so both
 * answer the same way. Each route enforces enablement and auth without relying on outer middleware.
 */
export function createMcpServerRoutes(
  deps: McpServerHttpDependencies,
  options: McpServerRoutesOptions,
): express.Router {
  const router = express.Router();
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
      const auth = deps.auth();
      res.setHeader(
        "WWW-Authenticate",
        challenge({ token: access.token, auth, origin: options.origin(req) }),
      );
      sendJson(res, 401, {
        error: access.token ? "invalid_token" : "unauthorized",
        error_description: deniedDescription(auth),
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
        if (parsed.status >= 500) {
          deps.logger.error({ err: parsed.error }, "MCP Server request failed");
        }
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
      const mcp = await import("@modelcontextprotocol/server");
      const { toNodeHandler } = await import("@modelcontextprotocol/node");
      const server = await deps.createMcpServer(access.permissions);
      handler = mcp.createMcpHandler(() => server, {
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

  router.all([...options.mcpPaths], (req, res) => {
    void serveMcp(req, res);
  });

  // Sign-in exists only while it is on. Every OAuth route answers for one of the owner's
  // addresses, or not at all.
  const requireOAuth: express.RequestHandler = (req, res, next) => {
    if (!deps.isEnabled() || !deps.auth().oauth) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    const origin = options.origin(req);
    if (!origin) {
      sendJson(res, 421, {
        error: "misdirected_request",
        error_description:
          "This address is not one Paseo knows. Add it as a custom URL in Paseo's MCP Server settings.",
      });
      return;
    }
    const oauth = deps.oauth();
    if (oauth.kind === "unavailable") {
      sendJson(res, 503, { error: "temporarily_unavailable", error_description: oauth.reason });
      return;
    }
    res.locals.urls = oauthUrlsForBase(origin);
    res.locals.oauth = oauth.server;
    next();
  };
  const urls = (res: express.Response): OAuthUrls => res.locals.urls as OAuthUrls;
  const oauthServer = (res: express.Response): OAuthServer => res.locals.oauth as OAuthServer;

  router.get(
    [PROTECTED_RESOURCE_PATH, `${PROTECTED_RESOURCE_PATH}/mcp`],
    requireOAuth,
    (_req, res) => {
      sendJson(res, 200, protectedResourceMetadata(urls(res)));
    },
  );
  router.get("/.well-known/oauth-authorization-server", requireOAuth, (_req, res) => {
    sendJson(res, 200, authorizationServerMetadata(urls(res)));
  });

  router.post(
    "/oauth/register",
    requireOAuth,
    express.json({ limit: FORM_BODY_LIMIT }),
    (req, res) => {
      const result = oauthServer(res).register(req.body);
      if (!result.ok) {
        sendJson(res, 400, { error: result.error, error_description: result.description });
        return;
      }
      sendJson(res, 201, {
        client_id: result.client.clientId,
        client_name: result.client.name,
        redirect_uris: result.client.redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      });
    },
  );

  // Checks the authorize query of `req`. Answers the browser itself when it is not valid.
  const authorizationFor = (
    req: express.Request,
    res: express.Response,
  ): AuthorizationRequest | null => {
    const query = new URL(req.originalUrl, "http://request.invalid").searchParams;
    const check = oauthServer(res).checkAuthorization(query, urls(res));
    if (check.kind === "page_error") {
      sendPage(res, 400, errorPage("Sign-in failed", check.description));
      return null;
    }
    if (check.kind === "redirect_error") {
      redirect(res, check.redirectTo);
      return null;
    }
    return check.request;
  };

  const renderCodePage = (
    res: express.Response,
    request: AuthorizationRequest,
    input: { status: number; notice: string | null; error: string | null },
  ) => {
    const query = authorizationQuery(request);
    sendPage(
      res,
      input.status,
      codePage({
        clientName: request.client.name,
        redirectHost: new URL(request.redirectUri).host,
        formPath: `${CODE_PATH}?${query}`,
        waitingPath: `${AUTHORIZE_PATH}?${query}`,
        notice: input.notice,
        error: input.error,
      }),
    );
  };

  router.get(AUTHORIZE_PATH, requireOAuth, (req, res) => {
    const request = authorizationFor(req, res);
    if (!request) return;
    try {
      const { browserKey } = deps.approvals.open(request);
      redirect(res, `${PENDING_PATH}/${browserKey}`);
    } catch (error) {
      if (!(error instanceof ApprovalLimitError)) throw error;
      // Anyone who reaches the server can fill the waiting slots. An approval code still works.
      renderCodePage(res, request, {
        status: 200,
        notice: "Too many sign-ins are waiting in Paseo. Use an approval code instead.",
        error: null,
      });
    }
  });

  router.get(`${PENDING_PATH}/:browserKey`, requireOAuth, (req, res) => {
    const browserKey = String(req.params.browserKey);
    const entry = deps.approvals.find(browserKey);
    if (!entry) {
      sendPage(
        res,
        410,
        errorPage(
          "Sign-in expired",
          "This sign-in is no longer waiting. Start again from the app.",
        ),
      );
      return;
    }
    if (entry.outcome.state === "pending") {
      sendPage(
        res,
        200,
        waitingPage({
          clientName: entry.approval.clientName,
          redirectHost: entry.approval.redirectHost,
          verificationCode: entry.approval.verificationCode,
          codePath: `${CODE_PATH}?${authorizationQuery(entry.request)}`,
        }),
      );
      return;
    }
    deps.approvals.finish(browserKey);
    redirect(
      res,
      entry.outcome.state === "approved"
        ? oauthServer(res).approve(entry.request, entry.outcome.permissions)
        : oauthServer(res).deny(entry.request, "The owner denied this sign-in."),
    );
  });

  router.get(CODE_PATH, requireOAuth, (req, res) => {
    const request = authorizationFor(req, res);
    if (!request) return;
    renderCodePage(res, request, { status: 200, notice: null, error: null });
  });

  router.post(
    CODE_PATH,
    requireOAuth,
    express.urlencoded({ extended: false, limit: FORM_BODY_LIMIT }),
    (req, res) => {
      const request = authorizationFor(req, res);
      if (!request) return;
      const permissions = deps.approvals.redeemCode(
        request,
        formParams(req.body).get("code") ?? "",
      );
      if (!permissions) {
        renderCodePage(res, request, {
          status: 400,
          notice: null,
          error: "That code is wrong or expired.",
        });
        return;
      }
      redirect(res, oauthServer(res).approve(request, permissions));
    },
  );

  router.post(
    "/oauth/token",
    requireOAuth,
    express.urlencoded({ extended: false, limit: FORM_BODY_LIMIT }),
    (req, res) => {
      res.setHeader("Pragma", "no-cache");
      const result = oauthServer(res).exchange(formParams(req.body), urls(res));
      if (!result.ok) {
        sendJson(res, result.error === "invalid_client" ? 401 : 400, {
          error: result.error,
          error_description: result.description,
        });
        return;
      }
      try {
        const issued = deps.credentials.issue({
          label: result.grant.clientName,
          authKind: "oauth",
          permissions: result.grant.permissions,
          expiresAt: null,
          redirectHost: new URL(result.grant.redirectUri).host,
        });
        sendJson(res, 200, { access_token: issued.token, token_type: "Bearer" });
      } catch (error) {
        if (error instanceof CredentialLimitError) {
          sendJson(res, 400, { error: "invalid_grant", error_description: error.message });
          return;
        }
        deps.logger.error({ err: error }, "MCP Server could not issue a sign-in token");
        sendJson(res, 500, { error: "server_error" });
      }
    },
  );

  const handleError: express.ErrorRequestHandler = (error, _req, res, _next) => {
    const status = errorStatus(error);
    if (status >= 500) deps.logger.error({ err: error }, "MCP Server request failed");
    if (!res.headersSent) {
      sendJson(res, status, { error: status >= 500 ? "server_error" : "invalid_request" });
    }
  };
  router.use(handleError);

  return router;
}

/**
 * Isolated HTTP app for an active tunnel. Serves only the MCP Server routes and returns JSON 404
 * for every other path: never Web UI, `/ws`, `/api/*`, or `/_internal/*`.
 */
export function createMcpServerTunnelListener(routes: express.RequestHandler): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(routes);
  app.use((_req, res) => {
    sendJson(res, 404, { error: "not_found" });
  });
  return app;
}
