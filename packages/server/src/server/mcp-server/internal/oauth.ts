import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { DaemonPermission } from "@getpaseo/protocol/messages";

/**
 * The OAuth 2.1 authorization server for the MCP Server: stateless dynamic client registration,
 * authorization request checks, and PKCE code exchange. It holds only short-lived codes in memory.
 */

const AUTHORIZATION_CODE_TTL_MS = 60_000;
const SEALED_REQUEST_TTL_MS = 3 * 60_000;
const MAX_OUTSTANDING_CODES = 100;
const MAX_CLIENT_NAME_LENGTH = 100;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 512;
const MAX_CLIENT_ID_LENGTH = 8_192;
const MAX_SEALED_REQUEST_LENGTH = 16_384;
const DEFAULT_CLIENT_NAME = "MCP client";
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
const RESOURCE_NAME = "Paseo";

export interface OAuthUrls {
  /** Origin of the authorization server, without a trailing slash. */
  issuer: string;
  /** The MCP endpoint URL this server issues tokens for. */
  resource: string;
}

export function oauthUrlsForBase(baseUrl: string): OAuthUrls {
  const base = new URL(baseUrl);
  const issuer = `${base.origin}${base.pathname.replace(/\/+$/u, "")}`;
  return { issuer, resource: `${issuer}/mcp` };
}

export function protectedResourceMetadata(urls: OAuthUrls) {
  return {
    resource: urls.resource,
    authorization_servers: [urls.issuer],
    bearer_methods_supported: ["header"],
    resource_name: RESOURCE_NAME,
  };
}

export function authorizationServerMetadata(urls: OAuthUrls) {
  return {
    issuer: urls.issuer,
    authorization_endpoint: `${urls.issuer}/oauth/authorize`,
    token_endpoint: `${urls.issuer}/oauth/token`,
    registration_endpoint: `${urls.issuer}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
  };
}

export interface OAuthClient {
  clientId: string;
  name: string;
  redirectUris: string[];
}

export interface AuthorizationRequest {
  client: OAuthClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | undefined;
  resource: string;
  issuer: string;
}

export type AuthorizationCheck =
  /** The client or its redirect cannot be trusted: show an error page, never redirect. */
  | { kind: "page_error"; description: string }
  /** A verified redirect exists, so the error goes back to the app. */
  | { kind: "redirect_error"; redirectTo: string }
  | { kind: "valid"; request: AuthorizationRequest };

export type RegistrationResult =
  | { ok: true; client: OAuthClient }
  | { ok: false; error: "invalid_redirect_uri" | "invalid_client_metadata"; description: string };

export interface GrantedCode {
  clientName: string;
  redirectUri: string;
  permissions: DaemonPermission[];
}

export type TokenExchangeResult =
  | { ok: true; grant: GrantedCode }
  | {
      ok: false;
      error: "invalid_request" | "invalid_client" | "invalid_grant" | "unsupported_grant_type";
      description: string;
    };

interface PendingCode {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  permissions: DaemonPermission[];
  expiresAtMs: number;
}

const ClientIdPayloadSchema = z.object({
  v: z.literal(1),
  n: z.string(),
  r: z.array(z.string()),
});

const SealedAuthRequestSchema = z.object({
  v: z.literal(1),
  id: z.string().min(1),
  c: z.string().min(1),
  r: z.string().min(1),
  h: z.string().min(1),
  s: z.string().optional(),
  u: z.string().min(1),
  i: z.string().min(1),
  e: z.number(),
});

const RegistrationSchema = z
  .object({
    client_name: z.string().optional(),
    redirect_uris: z.array(z.string()).optional(),
  })
  .passthrough();

function parseRedirect(value: string): URL | null {
  // URL.hash misses empty fragments, which RFC 6749 §3.1.2 also forbids.
  if (value.length > MAX_REDIRECT_URI_LENGTH || value.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const allowed =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname));
  return allowed && url.username === "" && url.password === "" ? url : null;
}

/** Loopback redirects ignore the port (RFC 8252 §7.3); HTTPS redirects match exactly. */
export function redirectMatches(registered: string, presented: string): boolean {
  const left = parseRedirect(registered);
  const right = parseRedirect(presented);
  if (!left || !right) return false;
  if (left.protocol === "https:" || right.protocol === "https:") return left.href === right.href;
  return (
    left.hostname === right.hostname &&
    left.pathname === right.pathname &&
    left.search === right.search
  );
}

function sameResource(urls: OAuthUrls, value: string | undefined): boolean {
  if (value === undefined) return true;
  try {
    return new URL(value).href === new URL(urls.resource).href;
  } catch {
    return false;
  }
}

function single(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

function withQuery(base: string, params: Record<string, string | undefined>): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

function equalStrings(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class OAuthServer {
  private readonly codes = new Map<string, PendingCode>();

  constructor(
    private readonly signingKey: Buffer,
    private readonly now: () => Date,
  ) {}

  register(rawBody: unknown): RegistrationResult {
    const parsed = RegistrationSchema.safeParse(rawBody);
    if (!parsed.success || !parsed.data.redirect_uris || parsed.data.redirect_uris.length === 0) {
      return {
        ok: false,
        error: "invalid_client_metadata",
        description: "Send at least one redirect URI.",
      };
    }
    if (parsed.data.redirect_uris.length > MAX_REDIRECT_URIS) {
      return {
        ok: false,
        error: "invalid_client_metadata",
        description: `Send at most ${MAX_REDIRECT_URIS} redirect URIs.`,
      };
    }
    const redirectUris: string[] = [];
    for (const uri of parsed.data.redirect_uris) {
      const url = parseRedirect(uri);
      if (!url) {
        return {
          ok: false,
          error: "invalid_redirect_uri",
          description: "Redirect URIs must use https:// or http:// on localhost.",
        };
      }
      redirectUris.push(url.href);
    }
    const name =
      parsed.data.client_name?.trim().slice(0, MAX_CLIENT_NAME_LENGTH) || DEFAULT_CLIENT_NAME;
    const body = Buffer.from(JSON.stringify({ v: 1, n: name, r: redirectUris })).toString(
      "base64url",
    );
    const clientId = `${body}.${this.sign("client-id", body)}`;
    return { ok: true, client: { clientId, name, redirectUris } };
  }

  checkAuthorization(params: URLSearchParams, urls: OAuthUrls): AuthorizationCheck {
    const clientId = single(params, "client_id");
    const redirectUri = single(params, "redirect_uri");
    if (!clientId || !redirectUri) {
      return { kind: "page_error", description: "client_id and redirect_uri are required." };
    }
    const client = this.parseClientId(clientId);
    if (!client) {
      return {
        kind: "page_error",
        description: "This app is not registered with Paseo. Reconnect it from the app.",
      };
    }
    const parsedRedirect = parseRedirect(redirectUri);
    if (
      !parsedRedirect ||
      !client.redirectUris.some((registered) => redirectMatches(registered, redirectUri))
    ) {
      return {
        kind: "page_error",
        description: "The app sent a redirect address it did not register.",
      };
    }
    const state =
      params.getAll("state").length <= 1 ? (params.get("state") ?? undefined) : undefined;
    const fail = (error: string, description: string): AuthorizationCheck => ({
      kind: "redirect_error",
      redirectTo: withQuery(redirectUri, {
        error,
        error_description: description,
        state,
        iss: urls.issuer,
      }),
    });
    if (params.getAll("state").length > 1) {
      return fail("invalid_request", "Send at most one state parameter.");
    }
    if (single(params, "response_type") !== "code") {
      return fail("unsupported_response_type", "Only response_type=code is supported.");
    }
    const codeChallenge = single(params, "code_challenge");
    if (
      single(params, "code_challenge_method") !== "S256" ||
      codeChallenge === undefined ||
      !CODE_CHALLENGE_PATTERN.test(codeChallenge)
    ) {
      return fail("invalid_request", "PKCE with code_challenge_method=S256 is required.");
    }
    if (params.getAll("resource").length > 1) {
      return fail("invalid_target", "Send one resource parameter.");
    }
    if (!sameResource(urls, single(params, "resource"))) {
      return fail("invalid_target", `This server only issues tokens for ${urls.resource}.`);
    }
    return {
      kind: "valid",
      request: {
        client,
        redirectUri,
        codeChallenge,
        state,
        resource: urls.resource,
        issuer: urls.issuer,
      },
    };
  }

  /**
   * Seals an authorization request into a short-lived HMAC-signed token so the one-time approval
   * code page can complete OAuth without allocating a slot in the 20-entry pending queue.
   */
  sealAuthorizationRequest(request: AuthorizationRequest): string {
    const id = randomBytes(12).toString("base64url");
    const payload = {
      v: 1 as const,
      id,
      c: request.client.clientId,
      r: request.redirectUri,
      h: request.codeChallenge,
      ...(request.state !== undefined ? { s: request.state } : {}),
      u: request.resource,
      i: request.issuer,
      e: this.now().getTime() + SEALED_REQUEST_TTL_MS,
    };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${this.sign("auth-req", body)}`;
  }

  unsealAuthorizationRequest(
    token: string,
    expectedIssuer: string,
  ): { id: string; request: AuthorizationRequest } | null {
    if (token.length > MAX_SEALED_REQUEST_LENGTH) return null;
    const [body, signature, extra] = token.split(".");
    if (!body || !signature || extra !== undefined) return null;
    if (!equalStrings(signature, this.sign("auth-req", body))) return null;
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    const parsed = SealedAuthRequestSchema.safeParse(json);
    if (!parsed.success) return null;
    if (parsed.data.e <= this.now().getTime()) return null;
    if (parsed.data.i !== expectedIssuer) return null;
    const client = this.parseClientId(parsed.data.c);
    if (!client) return null;
    return {
      id: parsed.data.id,
      request: {
        client,
        redirectUri: parsed.data.r,
        codeChallenge: parsed.data.h,
        state: parsed.data.s,
        resource: parsed.data.u,
        issuer: parsed.data.i,
      },
    };
  }

  /** Mints a single-use code and returns the redirect that hands it to the app. */
  approve(request: AuthorizationRequest, permissions: readonly DaemonPermission[]): string {
    const nowMs = this.now().getTime();
    for (const [code, pending] of this.codes) {
      if (pending.expiresAtMs <= nowMs) this.codes.delete(code);
    }
    if (this.codes.size >= MAX_OUTSTANDING_CODES) {
      const oldest = this.codes.keys().next().value;
      if (oldest !== undefined) this.codes.delete(oldest);
    }
    const code = randomBytes(32).toString("base64url");
    this.codes.set(code, {
      clientId: request.client.clientId,
      clientName: request.client.name,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      resource: request.resource,
      permissions: [...permissions],
      expiresAtMs: nowMs + AUTHORIZATION_CODE_TTL_MS,
    });
    return withQuery(request.redirectUri, { code, state: request.state, iss: request.issuer });
  }

  deny(request: AuthorizationRequest, description?: string): string {
    return withQuery(request.redirectUri, {
      error: "access_denied",
      error_description: description,
      state: request.state,
      iss: request.issuer,
    });
  }

  exchange(form: URLSearchParams, urls: OAuthUrls): TokenExchangeResult {
    if (single(form, "grant_type") !== "authorization_code") {
      return {
        ok: false,
        error: "unsupported_grant_type",
        description: "Only authorization_code is supported.",
      };
    }
    const code = single(form, "code");
    const redirectUri = single(form, "redirect_uri");
    const clientId = single(form, "client_id");
    const verifier = single(form, "code_verifier");
    if (!code || !redirectUri || !clientId || !verifier) {
      return {
        ok: false,
        error: "invalid_request",
        description: "code, redirect_uri, client_id and code_verifier are required.",
      };
    }
    if (!this.parseClientId(clientId)) {
      return { ok: false, error: "invalid_client", description: "The client is unknown." };
    }
    // A presented code is spent even when a later check fails (RFC 6749 §4.1.2).
    const pending = this.codes.get(code);
    this.codes.delete(code);
    if (
      !pending ||
      pending.expiresAtMs <= this.now().getTime() ||
      !equalStrings(pending.clientId, clientId) ||
      pending.redirectUri !== redirectUri ||
      pending.resource !== urls.resource ||
      !sameResource(urls, single(form, "resource")) ||
      !this.pkceVerifies(verifier, pending.codeChallenge)
    ) {
      return {
        ok: false,
        error: "invalid_grant",
        description: "The authorization code is invalid or expired.",
      };
    }
    return {
      ok: true,
      grant: {
        clientName: pending.clientName,
        redirectUri: pending.redirectUri,
        permissions: pending.permissions,
      },
    };
  }

  private sign(domain: string, payload: string): string {
    return createHmac("sha256", this.signingKey).update(`${domain}.${payload}`).digest("base64url");
  }

  private parseClientId(clientId: string): OAuthClient | null {
    if (clientId.length > MAX_CLIENT_ID_LENGTH) return null;
    const [body, signature, extra] = clientId.split(".");
    if (!body || !signature || extra !== undefined) return null;
    if (!equalStrings(signature, this.sign("client-id", body))) return null;
    let json: unknown;
    try {
      json = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    const payload = ClientIdPayloadSchema.safeParse(json);
    if (!payload.success) return null;
    return { clientId, name: payload.data.n, redirectUris: payload.data.r };
  }

  private pkceVerifies(verifier: string, challenge: string): boolean {
    if (!CODE_VERIFIER_PATTERN.test(verifier)) return false;
    const digest = createHash("sha256").update(verifier).digest("base64url");
    return equalStrings(digest, challenge);
  }
}
