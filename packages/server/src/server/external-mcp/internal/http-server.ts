import type { IncomingMessage, ServerResponse } from "node:http";
import express from "express";
import type { Logger } from "pino";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { ExternalMcpCredential } from "@getpaseo/protocol/messages";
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
const AUTHORIZE_PATH = "/oauth/authorize";
const PENDING_PATH = "/oauth/authorize/pending";
const CODE_PATH = "/oauth/authorize/code";

export interface ExternalMcpHttpDependencies {
  oauth: OAuthServer;
  approvals: Approvals;
  credentials: CredentialStore;
  /** The origin a request reached, or null when it names an address the owner did not set up. */
  origin(req: IncomingMessage): string | null;
  /** A fresh MCP server holding only the tools this credential may use. */
  createMcpServer(credential: ExternalMcpCredential): Promise<McpServer>;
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

/**
 * The External MCP listener's routes. It never serves the daemon's own API, WebSocket, or app:
 * only MCP, OAuth metadata, and the sign-in pages.
 */
export function createExternalMcpRequestListener(
  deps: ExternalMcpHttpDependencies,
): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("query parser", "simple");

  // Every route answers for one of the owner's addresses, or not at all.
  app.use((req, res, next) => {
    const origin = deps.origin(req);
    if (!origin) {
      sendJson(res, 421, {
        error: "misdirected_request",
        error_description:
          "This address is not one Paseo knows. Set it as the public URL in Paseo's External MCP settings.",
      });
      return;
    }
    res.locals.urls = oauthUrlsForBase(origin);
    next();
  });
  const urls = (res: express.Response): OAuthUrls => res.locals.urls as OAuthUrls;

  const protectedResource: express.RequestHandler = (_req, res) => {
    sendJson(res, 200, protectedResourceMetadata(urls(res)));
  };
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    sendJson(res, 200, authorizationServerMetadata(urls(res)));
  });

  app.all("/mcp", express.json({ limit: MCP_BODY_LIMIT }), (req, res) => {
    void serveMcp(req, res);
  });

  const serveMcp = async (req: express.Request, res: express.Response): Promise<void> => {
    // MCP apps call from servers. A browser page must never reach a bearer-token endpoint.
    if (header(req, "origin") !== undefined) {
      sendJson(res, 403, {
        error: "forbidden",
        error_description: "Browser requests are refused.",
      });
      return;
    }
    const token = bearerToken(req);
    const credential = token ? deps.credentials.authenticate(token) : null;
    if (!credential) {
      const metadataUrl = `${urls(res).issuer}/.well-known/oauth-protected-resource/mcp`;
      const challenge = token
        ? `Bearer error="invalid_token", resource_metadata="${metadataUrl}"`
        : `Bearer resource_metadata="${metadataUrl}"`;
      res.setHeader("WWW-Authenticate", challenge);
      sendJson(res, 401, {
        error: token ? "invalid_token" : "unauthorized",
        error_description: "Sign in to Paseo first.",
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
    let handler: ReturnType<typeof createMcpHandler> | null = null;
    try {
      const server = await deps.createMcpServer(credential);
      handler = createMcpHandler(() => server, {
        legacy: "stateless",
        onerror: (err: Error) => deps.logger.warn({ err }, "External MCP transport error"),
      });
      await toNodeHandler(handler)(req, res, req.body);
    } catch (err) {
      deps.logger.error({ err }, "External MCP request failed");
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

  app.post("/oauth/register", express.json({ limit: FORM_BODY_LIMIT }), (req, res) => {
    const result = deps.oauth.register(req.body);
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
  });

  // Checks the authorize query of `req`. Answers the browser itself when it is not valid.
  const authorizationFor = (
    req: express.Request,
    res: express.Response,
  ): AuthorizationRequest | null => {
    const query = new URL(req.originalUrl, "http://request.invalid").searchParams;
    const check = deps.oauth.checkAuthorization(query, urls(res));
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

  app.get(AUTHORIZE_PATH, (req, res) => {
    const request = authorizationFor(req, res);
    if (!request) return;
    try {
      const { browserKey } = deps.approvals.open(request);
      redirect(res, `${PENDING_PATH}/${browserKey}`);
    } catch (error) {
      if (!(error instanceof ApprovalLimitError)) throw error;
      // Anyone who reaches the listener can fill the waiting slots. An approval code still works.
      renderCodePage(res, request, {
        status: 200,
        notice: "Too many sign-ins are waiting in Paseo. Use an approval code instead.",
        error: null,
      });
    }
  });

  app.get(`${PENDING_PATH}/:browserKey`, (req, res) => {
    const entry = deps.approvals.find(req.params.browserKey);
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
    deps.approvals.finish(req.params.browserKey);
    redirect(
      res,
      entry.outcome.state === "approved"
        ? deps.oauth.approve(entry.request, entry.outcome.permissions)
        : deps.oauth.deny(entry.request, "The owner denied this sign-in."),
    );
  });

  app.get(CODE_PATH, (req, res) => {
    const request = authorizationFor(req, res);
    if (!request) return;
    renderCodePage(res, request, { status: 200, notice: null, error: null });
  });

  app.post(
    CODE_PATH,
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
      redirect(res, deps.oauth.approve(request, permissions));
    },
  );

  app.post(
    "/oauth/token",
    express.urlencoded({ extended: false, limit: FORM_BODY_LIMIT }),
    (req, res) => {
      void exchangeToken(req, res);
    },
  );

  const exchangeToken = async (req: express.Request, res: express.Response): Promise<void> => {
    res.setHeader("Pragma", "no-cache");
    const result = deps.oauth.exchange(formParams(req.body), urls(res));
    if (!result.ok) {
      sendJson(res, result.error === "invalid_client" ? 401 : 400, {
        error: result.error,
        error_description: result.description,
      });
      return;
    }
    try {
      const issued = await deps.credentials.issue({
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
      deps.logger.error({ err: error }, "External MCP token issue failed");
      sendJson(res, 500, { error: "server_error" });
    }
  };

  app.use((_req, res) => {
    sendJson(res, 404, { error: "not_found" });
  });

  const handleError: express.ErrorRequestHandler = (error, _req, res, _next) => {
    const status =
      typeof (error as { status?: unknown }).status === "number"
        ? (error as { status: number }).status
        : 500;
    if (status >= 500) deps.logger.error({ err: error }, "External MCP request failed");
    if (!res.headersSent) {
      sendJson(res, status, { error: status >= 500 ? "server_error" : "invalid_request" });
    }
  };
  app.use(handleError);

  return app;
}
