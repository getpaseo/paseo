export const PASEO_LINK_SCHEME = "paseo:";

export const INTERNAL_SETTINGS_SECTION_SLUGS = [
  "general",
  "hosts",
  "appearance",
  "sidebar",
  "chat",
  "browser",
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
  | { kind: "route"; route: PaseoStaticRoute };

function normalizeSegment(value: string): string {
  return value.trim();
}

function decodeSegmentStrict(raw: string): string | null {
  try {
    const decoded = normalizeSegment(decodeURIComponent(raw));
    return decoded || null;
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

function isPlainInternalUrl(url: URL): boolean {
  return (
    url.protocol.toLowerCase() === PASEO_LINK_SCHEME &&
    !url.username &&
    !url.password &&
    !url.port &&
    !url.search &&
    !url.hash
  );
}

/**
 * Parses a navigable in-app `paseo://` URL into a typed target.
 *
 * Intentionally rejects Electron's bundle origin (`paseo://app/...`), host pairing
 * links (`paseo://pair#offer=...` / `#connect=`), query/hash parameters, and unknown
 * paths so untrusted or non-navigable `paseo:` links are never routed or bounced out.
 */
export function parseInternalLink(input: string): PaseoInternalLinkTarget | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }

  if (!isPlainInternalUrl(url)) {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (!host || host === "app" || host === "pair") {
    return null;
  }

  const segments = url.pathname.split("/").filter(Boolean);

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

export function isPaseoInternalLinkTarget(value: unknown): value is PaseoInternalLinkTarget {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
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
