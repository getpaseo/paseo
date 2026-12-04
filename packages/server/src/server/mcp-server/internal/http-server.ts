import type { IncomingMessage, ServerResponse } from "node:http";
import express from "express";
import type { Logger } from "pino";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { DaemonPermission, McpServerAuthSettings } from "@getpaseo/protocol/messages";
import { ApprovalLimitError, type Approvals } from "./approvals.js";
import { CredentialLimitError, type CredentialStore } from "./credential-store.js";
import {
  authorizationServerMetadata,
  oauthUrlsForBase,
  protectedResourceMetadata,
  type OAuthServer,
  type OAuthUrls,
} from "./oauth.js";
import { resolveRequestOrigin } from "./origins.js";
import { codePage, errorPage, sendPage, setPageSecurityHeaders, waitingPage } from "./pages.js";

const MCP_BODY_LIMIT = "4mb";
const FORM_BODY_LIMIT = "16kb";
const PENDING_PATH = "/oauth/authorize/pending";
const DIRECT_CODE_PATH = "/oauth/authorize/code";

export interface McpServerHttpDependencies {
  oauth: OAuthServer;
  approvals: Approvals;
  credentials: CredentialStore;
  /** Effective auth settings, read per request so live configure takes effect immediately. */
  auth(): McpServerAuthSettings;
  /** Origins this listener answers as. See `knownOrigins`. */
  origins(): readonly string[];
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
 * The MCP Server listener's routes. It never serves the daemon's own API, WebSocket, or app:
 * only `/mcp` and, while OAuth is enabled, OAuth metadata and sign-in pages.
 */
export function createMcpServerRequestListener(deps: McpServerHttpDependencies): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("query parser", "simple");

  const urlsFor = (req: IncomingMessage): OAuthUrls | null => {
    const origin = resolveRequestOrigin(deps.origins(), {
      host: header(req, "host"),
      forwardedHost: header(req, "x-forwarded-host"),
      forwardedProto: header(req, "x-forwarded-proto"),
    });
    return origin ? oauthUrlsForBase(origin) : null;
  };

  // While OAuth is enabled, every route answers only for one of the owner's known addresses.
  app.use((req, res, next) => {
    if (!deps.auth().oauth) {
      next();
      return;
    }
    const urls = urlsFor(req);
    if (!urls) {
      sendJson(res, 421, {
        error: "misdirected_request",
        error_description:
          "This address is not one Paseo knows. Set it as the public URL in Paseo's MCP Server settings.",
      });
      return;
    }
    res.locals.urls = urls;
    next();
  });
  const urls = (res: express.Response): OAuthUrls => res.locals.urls as OAuthUrls;

  const requireOAuth: express.RequestHandler = (_req, res, next) => {
    if (!deps.auth().oauth) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    next();
  };

  const protectedResource: express.RequestHandler = (_req, res) => {
    sendJson(res, 200, protectedResourceMetadata(urls(res)));
  };
  app.get("/.well-known/oauth-protected-resource", requireOAuth, protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", requireOAuth, protectedResource);
  app.get("/.well-known/oauth-authorization-server", requireOAuth, (_req, res) => {
    sendJson(res, 200, authorizationServerMetadata(urls(res)));
  });

  app.all("/mcp", express.json({ limit: MCP_BODY_LIMIT }), (req, res) => {
    void serveMcp(req, res);
  });

  const serveMcp = async (req: express.Request, res: express.Response): Promise<void> => {
    // MCP apps call from servers. A browser page must never reach /mcp, even in unauthenticated mode.
    if (header(req, "origin") !== undefined) {
      sendJson(res, 403, {
        error: "forbidden",
        error_description: "Browser requests are refused.",
      });
      return;
    }
    const auth = deps.auth();
    let permissions: readonly DaemonPermission[];
    if (!auth.oauth && !auth.bearerTokens) {
      permissions = auth.defaultPermissions;
    } else {
      const token = bearerToken(req);
      const credential = token
        ? deps.credentials.authenticate(token, {
            oauth: auth.oauth,
            bearerTokens: auth.bearerTokens,
          })
        : null;
      if (!credential) {
        let challenge = token ? 'Bearer error="invalid_token"' : "Bearer";
        if (auth.oauth) {
          const metadataUrl = `${urls(res).issuer}/.well-known/oauth-protected-resource/mcp`;
          challenge += `${token ? ", " : " "}resource_metadata="${metadataUrl}"`;
        }
        res.setHeader("WWW-Authenticate", challenge);
        sendJson(res, 401, {
          error: token ? "invalid_token" : "unauthorized",
          error_description: auth.oauth
            ? "Sign in to Paseo first."
            : "Provide a valid Bearer token.",
        });
        return;
      }
      permissions = credential.permissions;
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
      const server = await deps.createMcpServer(permissions);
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

  app.post(
    "/oauth/register",
    requireOAuth,
    express.json({ limit: FORM_BODY_LIMIT }),
    (req, res) => {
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
    },
  );

  app.get("/oauth/authorize", requireOAuth, (req, res) => {
    const query = new URL(req.originalUrl, "http://request.invalid").searchParams;
    const check = deps.oauth.checkAuthorization(query, urls(res));
    if (check.kind === "page_error") {
      sendPage(res, 400, errorPage("Sign-in failed", check.description));
      return;
    }
    if (check.kind === "redirect_error") {
      redirect(res, check.redirectTo);
      return;
    }
    const clientIp = req.socket.remoteAddress ?? "unknown";
    try {
      const { browserKey } = deps.approvals.open(check.request, clientIp);
      redirect(res, `${PENDING_PATH}/${browserKey}`);
    } catch (error) {
      if (!(error instanceof ApprovalLimitError)) throw error;
      // Bypass the 20-slot pending queue with a stateless signed request so one-time approval codes
      // still work even when pending slots or per-IP limits are saturated.
      const sealed = deps.oauth.sealAuthorizationRequest(check.request);
      redirect(res, `${DIRECT_CODE_PATH}?req=${encodeURIComponent(sealed)}`);
    }
  });

  const renderDirectCodePage = (
    res: express.Response,
    sealedToken: string,
    clientName: string,
    redirectHost: string,
    status: number,
    error: string | null,
  ) => {
    sendPage(
      res,
      status,
      codePage({
        clientName,
        redirectHost,
        formPath: `${DIRECT_CODE_PATH}?req=${encodeURIComponent(sealedToken)}`,
        waitingPath: null,
        error,
      }),
    );
  };

  app.get(DIRECT_CODE_PATH, requireOAuth, (req, res) => {
    const sealedToken = typeof req.query.req === "string" ? req.query.req : "";
    const unsealed = deps.oauth.unsealAuthorizationRequest(sealedToken, urls(res).issuer);
    if (!unsealed) {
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
    renderDirectCodePage(
      res,
      sealedToken,
      unsealed.request.client.name,
      new URL(unsealed.request.redirectUri).host,
      200,
      null,
    );
  });

  app.post(
    DIRECT_CODE_PATH,
    requireOAuth,
    express.urlencoded({ extended: false, limit: FORM_BODY_LIMIT }),
    (req, res) => {
      const sealedToken = typeof req.query.req === "string" ? req.query.req : "";
      const unsealed = deps.oauth.unsealAuthorizationRequest(sealedToken, urls(res).issuer);
      if (!unsealed) {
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
      const code = formParams(req.body).get("code") ?? "";
      const redemption = deps.approvals.redeemCodeDirect(code, {
        requestId: unsealed.id,
        clientIp: req.socket.remoteAddress ?? "unknown",
      });
      if (redemption.kind === "approved") {
        redirect(res, deps.oauth.approve(unsealed.request, redemption.permissions));
        return;
      }
      if (redemption.kind === "locked") {
        redirect(res, deps.oauth.deny(unsealed.request, "Too many wrong approval codes."));
        return;
      }
      renderDirectCodePage(
        res,
        sealedToken,
        unsealed.request.client.name,
        new URL(unsealed.request.redirectUri).host,
        400,
        "That code is wrong or expired.",
      );
    },
  );

  // Sends the browser back to the app once the owner decided. Returns false while still waiting.
  const finishIfDecided = (browserKey: string, res: express.Response): boolean => {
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
      return true;
    }
    if (entry.outcome.state === "pending") return false;
    deps.approvals.finish(browserKey);
    if (entry.outcome.state === "approved") {
      redirect(res, deps.oauth.approve(entry.request, entry.outcome.permissions));
    } else {
      const description =
        entry.outcome.reason === "too_many_attempts"
          ? "Too many wrong approval codes."
          : "The owner denied this sign-in.";
      redirect(res, deps.oauth.deny(entry.request, description));
    }
    return true;
  };

  app.get(`${PENDING_PATH}/:browserKey`, requireOAuth, (req, res) => {
    const { browserKey } = req.params;
    if (finishIfDecided(browserKey, res)) return;
    const entry = deps.approvals.find(browserKey)!;
    sendPage(
      res,
      200,
      waitingPage({
        clientName: entry.approval.clientName,
        redirectHost: entry.approval.redirectHost,
        verificationCode: entry.approval.verificationCode,
        codePath: `${PENDING_PATH}/${browserKey}/code`,
      }),
    );
  });

  const renderPendingCodePage = (
    res: express.Response,
    browserKey: string,
    status: number,
    error: string | null,
  ) => {
    const entry = deps.approvals.find(browserKey)!;
    sendPage(
      res,
      status,
      codePage({
        clientName: entry.approval.clientName,
        redirectHost: entry.approval.redirectHost,
        formPath: `${PENDING_PATH}/${browserKey}/code`,
        waitingPath: `${PENDING_PATH}/${browserKey}`,
        error,
      }),
    );
  };

  app.get(`${PENDING_PATH}/:browserKey/code`, requireOAuth, (req, res) => {
    const { browserKey } = req.params;
    if (finishIfDecided(browserKey, res)) return;
    renderPendingCodePage(res, browserKey, 200, null);
  });

  app.post(
    `${PENDING_PATH}/:browserKey/code`,
    requireOAuth,
    express.urlencoded({ extended: false, limit: FORM_BODY_LIMIT }),
    (req, res) => {
      const { browserKey } = req.params;
      if (finishIfDecided(browserKey, res)) return;
      const code = formParams(req.body).get("code") ?? "";
      const redemption = deps.approvals.redeemCode(browserKey, code);
      if (redemption === "invalid") {
        renderPendingCodePage(res, browserKey, 400, "That code is wrong or expired.");
        return;
      }
      finishIfDecided(browserKey, res);
    },
  );

  app.post(
    "/oauth/token",
    requireOAuth,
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
      deps.logger.error({ err: error }, "MCP Server token issue failed");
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
    if (status >= 500) deps.logger.error({ err: error }, "MCP Server request failed");
    if (!res.headersSent) {
      sendJson(res, status, { error: status >= 500 ? "server_error" : "invalid_request" });
    }
  };
  app.use(handleError);

  return app;
}
