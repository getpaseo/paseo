export const PASEO_LINK_SCHEME = "paseo:";

export const INTERNAL_SETTINGS_SECTION_SLUGS = [
  "general",
  "hosts",
  "appearance",
  "sidebar",
  "chat",
  "shortcuts",
  "notifications",
  "about",
] as const;

export type InternalSettingsSectionSlug = (typeof INTERNAL_SETTINGS_SECTION_SLUGS)[number];

const INTERNAL_SETTINGS_SECTION_SET = new Set<string>(INTERNAL_SETTINGS_SECTION_SLUGS);

const STATIC_TOP_LEVEL_HOSTS = new Set(["sessions", "schedules", "open-project", "new"]);

export type PaseoStaticRoute =
  | "/settings"
  | `/settings/${InternalSettingsSectionSlug}`
  | "/sessions"
  | "/schedules"
  | "/open-project"
  | "/new";

export type PaseoInternalLinkTarget =
  | { kind: "agent"; serverId: string; agentId: string }
  | { kind: "workspace"; serverId: string; workspaceId: string }
  | {
      kind: "plugin-surface";
      serverId: string;
      pluginId: string;
      surfaceKind: "surface" | "sidebar";
      surfaceId: string;
      params?: Record<string, string>;
    }
  | { kind: "route"; route: PaseoStaticRoute };

const SCREEN_PARAM_PREFIX = "param.";
const RESERVED_PARAM_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_SCREEN_PARAMS = 16;
// Control characters and unpaired surrogates (which encodeURIComponent cannot encode).
const INVALID_TEXT = /[\p{Cc}\p{Cs}]/u;

function isPluginSurfaceKind(value: unknown): value is "surface" | "sidebar" {
  return value === "surface" || value === "sidebar";
}

function isPluginSegment(value: unknown): value is string {
  if (typeof value !== "string" || INVALID_TEXT.test(value) || /[/\\]/.test(value)) return false;
  const segment = value.trim();
  return segment !== "" && segment !== "." && segment !== "..";
}

function isScreenParam(key: string, value: unknown): boolean {
  return (
    /^[A-Za-z0-9._-]{1,64}$/.test(key) &&
    !RESERVED_PARAM_KEYS.has(key) &&
    typeof value === "string" &&
    value.length <= 256 &&
    !INVALID_TEXT.test(value)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isScreenParams(value: unknown): value is Record<string, string> {
  if (!isPlainRecord(value)) return false;
  const keys = Reflect.ownKeys(value);
  return (
    keys.length <= MAX_SCREEN_PARAMS &&
    keys.every((key) => {
      const entry = Object.getOwnPropertyDescriptor(value, key);
      return typeof key === "string" && entry?.enumerable && isScreenParam(key, entry.value);
    })
  );
}

function normalizeSegment(value: string): string {
  return value.trim();
}

function decodeSegmentStrict(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return INVALID_TEXT.test(decoded) ? null : normalizeSegment(decoded) || null;
  } catch {
    return null;
  }
}

export function buildInternalLinkRoute(target: PaseoInternalLinkTarget): string {
  if (target.kind === "agent") {
    const serverId = normalizeSegment(target.serverId);
    const agentId = normalizeSegment(target.agentId);
    if (!serverId || !agentId) {
      throw new Error("Agent internal links require a server ID and agent ID.");
    }
    return `/h/${encodeURIComponent(serverId)}/agent/${encodeURIComponent(agentId)}`;
  }

  if (target.kind === "workspace") {
    const serverId = normalizeSegment(target.serverId);
    const workspaceId = normalizeSegment(target.workspaceId);
    if (!serverId || !workspaceId) {
      throw new Error("Workspace internal links require a server ID and workspace ID.");
    }
    return `/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(workspaceId)}`;
  }

  if (target.kind === "plugin-surface") {
    if (!isPaseoInternalLinkTarget(target)) {
      throw new Error("Invalid plugin surface internal link.");
    }
    const { serverId, pluginId, surfaceKind, surfaceId, params = {} } = target;
    const path = `/h/${encodeURIComponent(serverId)}/plugin/${encodeURIComponent(pluginId)}/${surfaceKind}/${encodeURIComponent(surfaceId)}`;
    const query = Object.keys(params)
      .sort()
      .map((key) => `${SCREEN_PARAM_PREFIX}${key}=${encodeURIComponent(params[key])}`)
      .join("&");
    return query ? `${path}?${query}` : path;
  }

  return target.route;
}

export function buildInternalLink(target: PaseoInternalLinkTarget): string {
  return `paseo:/${buildInternalLinkRoute(target)}`;
}

function parseHostTarget(segments: readonly string[]): PaseoInternalLinkTarget | null {
  if (segments.length !== 3) {
    return null;
  }
  const serverId = decodeSegmentStrict(segments[0] ?? "");
  const resource = segments[1];
  const resourceId = decodeSegmentStrict(segments[2] ?? "");
  if (!serverId || !resourceId) {
    return null;
  }
  if (resource === "agent") {
    return { kind: "agent", serverId, agentId: resourceId };
  }
  if (resource === "workspace") {
    return { kind: "workspace", serverId, workspaceId: resourceId };
  }
  return null;
}

function parseSettingsTarget(segments: readonly string[]): PaseoInternalLinkTarget | null {
  if (segments.length === 0) {
    return { kind: "route", route: "/settings" };
  }
  if (segments.length !== 1) {
    return null;
  }
  const section = decodeSegmentStrict(segments[0] ?? "")?.toLowerCase();
  if (!section || !INTERNAL_SETTINGS_SECTION_SET.has(section)) {
    return null;
  }
  return {
    kind: "route",
    route: `/settings/${section as InternalSettingsSectionSlug}`,
  };
}

function parsePluginSurfaceTarget(
  segments: readonly string[],
  query: URLSearchParams,
): PaseoInternalLinkTarget | null {
  const [server, , plugin, surfaceKind, surface] = segments;
  if (segments.length !== 5 || !isPluginSurfaceKind(surfaceKind)) {
    return null;
  }
  const serverId = decodeSegmentStrict(server);
  const pluginId = decodeSegmentStrict(plugin);
  const surfaceId = decodeSegmentStrict(surface);
  if (!isPluginSegment(serverId) || !isPluginSegment(pluginId) || !isPluginSegment(surfaceId)) {
    return null;
  }
  const params: Record<string, string> = {};
  let count = 0;
  for (const [name, value] of query) {
    if (!name.startsWith(SCREEN_PARAM_PREFIX) || count >= MAX_SCREEN_PARAMS) return null;
    const key = name.slice(SCREEN_PARAM_PREFIX.length);
    if (!isScreenParam(key, value) || Object.hasOwn(params, key)) return null;
    params[key] = value;
    count++;
  }
  return {
    kind: "plugin-surface",
    serverId,
    pluginId,
    surfaceKind,
    surfaceId,
    ...(count ? { params } : {}),
  };
}

/**
 * Parses a navigable in-app `paseo://` URL into a typed target.
 *
 * Intentionally rejects Electron's bundle origin (`paseo://app/...`), host pairing
 * links (`paseo://pair#offer=...` / `#connect=`), fragments, non-screen queries, and unknown
 * paths so untrusted or non-navigable `paseo:` links are never routed or bounced out.
 */
export function parseInternalLink(input: string): PaseoInternalLinkTarget | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }

  if (
    url.protocol.toLowerCase() !== PASEO_LINK_SCHEME ||
    url.username ||
    url.password ||
    url.port ||
    url.hash
  ) {
    return null;
  }

  // URL strips tabs/newlines and collapses even percent-encoded dot segments before parsing.
  if (
    INVALID_TEXT.test(input) ||
    /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(input.trim().split(/[?#]/, 1)[0])
  ) {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (!host || host === "app" || host === "pair") {
    return null;
  }

  const path = url.pathname.slice(1).split("/");
  if (host === "h" && path[1] === "plugin") {
    return parsePluginSurfaceTarget(path, url.searchParams);
  }
  if (url.search) return null;

  const segments = path.filter(Boolean);

  if (host === "h") {
    return parseHostTarget(segments);
  }

  if (host === "settings") {
    return parseSettingsTarget(segments);
  }

  if (STATIC_TOP_LEVEL_HOSTS.has(host) && segments.length === 0) {
    return {
      kind: "route",
      route: `/${host}` as PaseoStaticRoute,
    };
  }

  return null;
}

function isPluginSurfaceTarget(record: Record<string, unknown>): boolean {
  return (
    isPluginSegment(record.serverId) &&
    isPluginSegment(record.pluginId) &&
    isPluginSurfaceKind(record.surfaceKind) &&
    isPluginSegment(record.surfaceId) &&
    (record.params === undefined || isScreenParams(record.params))
  );
}

export function isPaseoInternalLinkTarget(record: unknown): record is PaseoInternalLinkTarget {
  if (!isPlainRecord(record)) return false;
  if (record.kind === "plugin-surface") return isPluginSurfaceTarget(record);
  if (record.kind === "agent") {
    return (
      typeof record.serverId === "string" &&
      record.serverId.trim().length > 0 &&
      typeof record.agentId === "string" &&
      record.agentId.trim().length > 0
    );
  }
  if (record.kind === "workspace") {
    return (
      typeof record.serverId === "string" &&
      record.serverId.trim().length > 0 &&
      typeof record.workspaceId === "string" &&
      record.workspaceId.trim().length > 0
    );
  }
  if (record.kind === "route" && typeof record.route === "string") {
    if (
      record.route === "/settings" ||
      record.route === "/sessions" ||
      record.route === "/schedules" ||
      record.route === "/open-project" ||
      record.route === "/new"
    ) {
      return true;
    }
    if (record.route.startsWith("/settings/")) {
      const section = record.route.slice("/settings/".length);
      return INTERNAL_SETTINGS_SECTION_SET.has(section);
    }
  }
  return false;
}
