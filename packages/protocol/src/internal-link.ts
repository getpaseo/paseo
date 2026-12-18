import {
  buildPaseoDeepLink,
  buildPaseoDeepLinkRoute,
  isPaseoDeepLink,
  parsePaseoDeepLink,
  type PaseoDeepLink,
} from "./deep-link.js";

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

export type PaseoInternalLinkTarget = PaseoDeepLink | { kind: "route"; route: PaseoStaticRoute };

function hasControlChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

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
  if (target.kind === "route") {
    return target.route;
  }
  return buildPaseoDeepLinkRoute(target);
}

export function buildInternalLink(target: PaseoInternalLinkTarget): string {
  if (target.kind === "route") {
    return `paseo:/${target.route}`;
  }
  return buildPaseoDeepLink(target);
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
 * Supports host/workspace/tab deep links (`paseo://h/...`) as well as static top-level
 * routes (`paseo://settings/...`, `paseo://sessions`, `paseo://schedules`,
 * `paseo://open-project`, `paseo://new`).
 *
 * Intentionally rejects Electron's bundle origin (`paseo://app/...`), host pairing
 * links (`paseo://pair#offer=...` / `#connect=`), unauthorized query/hash parameters,
 * and unknown paths so untrusted or non-navigable `paseo:` links are never routed or bounced out.
 */
export function parseInternalLink(input: string): PaseoInternalLinkTarget | null {
  if (
    typeof input !== "string" ||
    input.length === 0 ||
    input !== input.trim() ||
    hasControlChars(input)
  ) {
    return null;
  }

  const deepLink = parsePaseoDeepLink(input);
  if (deepLink) {
    return deepLink;
  }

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
  if (!host || host === "app" || host === "pair" || host === "h") {
    return null;
  }

  const segments = url.pathname.split("/").filter(Boolean);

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
    return false;
  }
  return isPaseoDeepLink(value);
}
