import { parseConnectionUri, serializeConnectionUriForStorage } from "@/utils/daemon-endpoints";

export interface DirectConnectionHostInput {
  host: string;
  port: string;
  useTls: boolean;
  password: string;
}

export interface DirectConnectionHostLabels {
  hostRequired: string;
  invalidPort: string;
}

export interface NormalizedDirectConnectionHost {
  host: string;
  /** Port typed into the host field, if any. Overrides the separate port field. */
  port: string | null;
  isIpv6: boolean;
}

export interface ParsedDirectConnectionAddress {
  /** Lowercased scheme without `://`, if present (e.g. "tcp", "http", "https", "ws", "wss"). */
  scheme: string | null;
  host: string;
  /** Explicit port text after `:`, if present (`""` when a trailing `:` had no port). */
  port: string | null;
  isIpv6: boolean;
  /** Path suffix starting with `/`, or empty string when omitted. */
  path: string;
  /** Password from `?password=` (or URL userinfo when query password is absent), if present. */
  password: string | null;
  /** Explicit `ssl` query flag (`"true"` / `"false"`), or null when omitted. */
  sslParam: boolean | null;
  /** True when the query has an `invite` key, even an empty one, as the connection URI parser reads keys. */
  hasInvite: boolean;
}

export interface DirectConnectionPasteFields {
  host: string;
  port?: string;
  useTls?: boolean;
  password?: string;
}

const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\//i;
const BRACKETED_IPV6_PATTERN = /^\[([^\]]*)\](?::(.*))?$/;
const DIGITS_ONLY_PATTERN = /^\d+$/;
const DIRECT_CONNECTION_SCHEMES = new Set(["tcp", "http", "https", "ws", "wss"]);

export function defaultPortForDirectScheme(scheme: string | null): string | null {
  if (scheme === "https" || scheme === "wss") return "443";
  if (scheme === "http" || scheme === "ws") return "80";
  return null;
}

export function resolveDirectSchemeTls(
  scheme: string | null,
  sslParam: boolean | null,
): boolean | undefined {
  if (scheme === "https" || scheme === "wss") return true;
  if (scheme === "http" || scheme === "ws") return false;
  if (scheme === "tcp") return sslParam === true;
  return sslParam ?? undefined;
}

function decodeUserinfoComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseSslParam(value: string | null): boolean | null {
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

function parseValidPortNumber(raw: string): number | null {
  if (!DIGITS_ONLY_PATTERN.test(raw)) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function parseValidPort(raw: string): string | null {
  const port = parseValidPortNumber(raw);
  return port === null ? null : String(port);
}

function stripUserinfo(
  authority: string,
  hasScheme: boolean,
): { authority: string; password: string | null } {
  const atIndex = hasScheme ? authority.lastIndexOf("@") : -1;
  if (atIndex === -1) return { authority, password: null };
  const userinfo = authority.slice(0, atIndex);
  const hostPort = authority.slice(atIndex + 1);
  const colonIndex = userinfo.indexOf(":");
  if (colonIndex === -1) return { authority: hostPort, password: null };
  const decoded = decodeUserinfoComponent(userinfo.slice(colonIndex + 1));
  return { authority: hostPort, password: decoded || null };
}

function splitAuthorityHostPort(authority: string): {
  host: string;
  port: string | null;
  isIpv6: boolean;
} {
  const bracketed = BRACKETED_IPV6_PATTERN.exec(authority);
  if (bracketed) {
    return {
      host: bracketed[1] ?? "",
      port: bracketed[2] ?? null,
      isIpv6: true,
    };
  }
  const parts = authority.split(":");
  if (parts.length === 2) {
    return { host: parts[0] ?? "", port: parts[1] ?? "", isIpv6: false };
  }
  return { host: authority, port: null, isIpv6: parts.length > 2 };
}

function hasInvalidPasteHost(host: string): boolean {
  return !host || /[\s[\]@]/.test(host);
}

function resolvePastePort(address: ParsedDirectConnectionAddress): string | null | undefined {
  if (address.port !== null) return parseValidPort(address.port);
  return defaultPortForDirectScheme(address.scheme) ?? undefined;
}

/**
 * Lenient split of a direct-connection address or URI into host, port, scheme, and credentials.
 * Keeps invalid port text intact so callers can decide whether to carry it as text or reject it.
 */
export function parseDirectConnectionAddress(input: string): ParsedDirectConnectionAddress {
  const trimmed = input.trim();
  if (!trimmed) {
    return {
      scheme: null,
      host: "",
      port: null,
      isIpv6: false,
      path: "",
      password: null,
      sslParam: null,
      hasInvite: false,
    };
  }

  const schemeMatch = SCHEME_PATTERN.exec(trimmed);
  const scheme = schemeMatch ? (schemeMatch[1] ?? "").toLowerCase() : null;
  const rest = schemeMatch ? trimmed.slice(schemeMatch[0].length) : trimmed;

  const hashIndex = rest.indexOf("#");
  const beforeHash = hashIndex === -1 ? rest : rest.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  const beforeQuery = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = new URLSearchParams(queryIndex === -1 ? "" : beforeHash.slice(queryIndex + 1));

  const slashIndex = beforeQuery.indexOf("/");
  const rawAuthority = slashIndex === -1 ? beforeQuery : beforeQuery.slice(0, slashIndex);
  const path = slashIndex === -1 ? "" : beforeQuery.slice(slashIndex);

  const { authority, password: userinfoPassword } = stripUserinfo(rawAuthority, scheme !== null);
  const { host, port, isIpv6 } = splitAuthorityHostPort(authority);

  return {
    scheme,
    host,
    port,
    isIpv6,
    path,
    password: query.get("password") || userinfoPassword || null,
    sslParam: parseSslParam(query.get("ssl")),
    hasInvite: query.has("invite"),
  };
}

/** The three link formats a daemon prints for pairing: `relay://`, `#connect=`, and `#offer=`. */
export function isPairingLink(input: string): boolean {
  const trimmed = input.trim();
  return (
    trimmed.toLowerCase().startsWith("relay://") ||
    trimmed.includes("#connect=") ||
    trimmed.includes("#offer=")
  );
}

/** The `host:port` a connection dials, with IPv6 hosts bracketed. */
export function directEndpoint(address: { host: string; port: number; isIpv6: boolean }): string {
  return address.isIpv6 ? `[${address.host}]:${address.port}` : `${address.host}:${address.port}`;
}

/**
 * What a text is as an invited `tcp://` link, as Pair or invite prints for Direct and Tailscale
 * hosts. `invalid` is a link that asks to redeem an invite but cannot: the Direct form keeps it as a
 * link so it fails with a message instead of connecting without the invite.
 */
export type DirectInviteLink =
  | { status: "none" }
  | { status: "invalid"; reason: "empty" | "malformed" }
  | { status: "valid"; endpoint: string; useTls: boolean; invite: string; password?: string };

export function readDirectInviteLink(input: string): DirectInviteLink {
  const trimmed = input.trim();
  if (/[\r\n]/.test(trimmed)) return { status: "none" };
  const address = parseDirectConnectionAddress(trimmed);
  if (address.scheme !== "tcp" || !address.hasInvite) return { status: "none" };
  try {
    const parsed = parseConnectionUri(trimmed);
    if (!parsed.invite) return { status: "invalid", reason: "empty" };
    return {
      status: "valid",
      endpoint: directEndpoint(parsed),
      useTls: parsed.useTls,
      invite: parsed.invite,
      ...(parsed.password ? { password: parsed.password } : {}),
    };
  } catch {
    return { status: "invalid", reason: "malformed" };
  }
}

/** Anything the pair-link modal and the QR scanner can redeem: a pairing link or a valid invited `tcp://` link. */
export function isImportableConnectionLink(input: string): boolean {
  return isPairingLink(input) || readDirectInviteLink(input).status === "valid";
}

function shouldNormalizeBareHostPaste(
  trimmed: string,
  address: ParsedDirectConnectionAddress,
): boolean {
  const hasOnlyTrailingSlashes = address.path.length > 0 && /^\/+$/.test(address.path);
  if (address.path.length > 0 && !hasOnlyTrailingSlashes) return false;
  return hasOnlyTrailingSlashes || (address.isIpv6 && trimmed.startsWith("["));
}

/**
 * Extracts structured Direct connection form fields from a pasted `host:port`, bracketed IPv6,
 * or supported URI (`http`, `https`, `ws`, `wss`, `tcp`). Returns `null` when the text is a plain
 * host, bare IPv6, pairing link, unsupported scheme, or contains an invalid explicit port.
 */
export function parseDirectConnectionPaste(input: string): DirectConnectionPasteFields | null {
  const trimmed = input.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || isPairingLink(trimmed)) return null;

  const address = parseDirectConnectionAddress(trimmed);
  if (address.scheme !== null && !DIRECT_CONNECTION_SCHEMES.has(address.scheme)) return null;
  if (hasInvalidPasteHost(address.host)) return null;

  const port = resolvePastePort(address);
  if (port === null) return null;

  const useTls = resolveDirectSchemeTls(address.scheme, address.sslParam);
  // A pasted `tcp://` URI is a complete Paseo connection string: omitting `?password=` means no
  // password and clears any credential left over from a previous host.
  const password =
    address.scheme === "tcp" ? (address.password ?? "") : (address.password ?? undefined);

  if (
    port === undefined &&
    useTls === undefined &&
    password === undefined &&
    !shouldNormalizeBareHostPaste(trimmed, address)
  ) {
    return null;
  }

  return {
    host: address.host,
    ...(port !== undefined ? { port } : {}),
    ...(useTls !== undefined ? { useTls } : {}),
    ...(password !== undefined ? { password } : {}),
  };
}

export interface ResolvedDirectHostDraft {
  host: string;
  port: string;
  isIpv6: boolean;
  useTls: boolean;
  password: string;
}

/**
 * Resolves a Form draft where Host may still contain a manually typed `host:port` or URI.
 * Honors explicit scheme, port, `ssl`, and `password` settings from Host while preserving
 * separate form fields for anything Host did not specify.
 */
export function resolveDirectHostDraft(draft: DirectConnectionHostInput): ResolvedDirectHostDraft {
  const address = parseDirectConnectionAddress(draft.host);
  const explicitPort = address.port !== null && address.port.length > 0 ? address.port : null;
  const port = (explicitPort ?? defaultPortForDirectScheme(address.scheme) ?? draft.port).trim();

  let useTls = draft.useTls;
  if (address.scheme === "https" || address.scheme === "wss") {
    useTls = true;
  } else if (address.scheme === "http" || address.scheme === "ws") {
    useTls = false;
  } else if (address.sslParam !== null) {
    useTls = address.sslParam;
  }

  return {
    host: address.host,
    port,
    isIpv6: address.isIpv6,
    useTls,
    password: address.password ?? draft.password,
  };
}

/**
 * Users often paste `host:port` or a full URL into the host field.
 * Reduce it to a bare host (plus an optional port) before building the URI.
 */
export function normalizeDirectConnectionHost(input: string): NormalizedDirectConnectionHost {
  const address = parseDirectConnectionAddress(input);
  if (address.port !== null && !DIGITS_ONLY_PATTERN.test(address.port)) {
    if (address.isIpv6 && address.port === "") {
      return { host: address.host, port: null, isIpv6: true };
    }
    if (!address.isIpv6) {
      return { host: `${address.host}:${address.port}`, port: null, isIpv6: false };
    }
  }
  return {
    host: address.host,
    port: address.port || null,
    isIpv6: address.isIpv6,
  };
}

export function buildDirectConnectionUri(
  draft: DirectConnectionHostInput,
  labels: DirectConnectionHostLabels,
): string {
  const resolved = resolveDirectHostDraft(draft);
  if (!resolved.host) {
    throw new Error(labels.hostRequired);
  }
  const port = parseValidPortNumber(resolved.port);
  if (port === null) {
    throw new Error(labels.invalidPort);
  }

  return serializeConnectionUriForStorage({
    host: resolved.host,
    port,
    isIpv6: resolved.isIpv6,
    useTls: resolved.useTls,
    ...(resolved.password ? { password: resolved.password } : {}),
  });
}
