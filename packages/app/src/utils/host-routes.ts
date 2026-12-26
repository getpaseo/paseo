import { Buffer } from "buffer";
import { buildAgentDeepLinkRoute } from "@getpaseo/protocol/agent-deep-link";
import {
  INTERNAL_SETTINGS_SECTION_SLUGS,
  type InternalSettingsSectionSlug,
} from "@getpaseo/protocol/internal-link";

type NullableString = string | null | undefined;
const BASE64_WORKSPACE_ID_PREFIX = "b64_";

function stripSearchAndHash(pathname: string): string {
  const hashIndex = pathname.indexOf("#");
  const queryIndex = pathname.indexOf("?");
  const end = [hashIndex, queryIndex]
    .filter((index) => index >= 0)
    .reduce((min, index) => Math.min(min, index), pathname.length);
  return pathname.slice(0, end);
}

function extractSearch(pathname: string): string {
  const queryIndex = pathname.indexOf("?");
  if (queryIndex < 0) {
    return "";
  }
  const hashIndex = pathname.indexOf("#", queryIndex);
  return hashIndex >= 0
    ? pathname.slice(queryIndex + 1, hashIndex)
    : pathname.slice(queryIndex + 1);
}

function extractHash(pathname: string): string {
  const hashIndex = pathname.indexOf("#");
  return hashIndex >= 0 ? pathname.slice(hashIndex) : "";
}

function trimNonEmpty(value: NullableString): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

export function decodeHostRouteSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function decodeSegment(value: string): string {
  return decodeHostRouteSegment(value);
}

function toBase64UrlNoPad(input: string): string {
  return Buffer.from(input, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeBase64UrlNoPadUtf8(input: string): string | null {
  const normalized = input.trim();
  if (normalized.length === 0) {
    return null;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(normalized)) {
    return null;
  }

  const base64 = normalized.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");

  let decoded: string;
  try {
    decoded = Buffer.from(padded, "base64").toString("utf8");
  } catch {
    return null;
  }

  return decoded;
}

function tryDecodeBase64UrlNoPadUtf8(input: string): string | null {
  const normalized = input.trim();
  const decoded = decodeBase64UrlNoPadUtf8(normalized);
  if (!decoded) {
    return null;
  }

  // Validate via round-trip to avoid false positives ("workspace-1" etc).
  if (toBase64UrlNoPad(decoded) !== normalized) {
    return null;
  }

  return decoded;
}

function normalizeWorkspaceId(value: string): string {
  return value.trim();
}

function isUrlSafeWorkspaceId(value: string): boolean {
  return /^[A-Za-z0-9._~-]+$/.test(value);
}

function isLegacyPathLikeWorkspaceValue(value: string): boolean {
  return value.includes("/") || value.includes("\\") || /^[A-Za-z]:[\\/]/.test(value);
}

function hasLegacyDecodeNoise(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint == null) continue;
    if (codePoint < 0x20 || codePoint === 0x7f || codePoint === 0xfffd) return true;
  }
  return false;
}

function isCleanLegacyPathDecode(value: string): boolean {
  return isLegacyPathLikeWorkspaceValue(value) && !hasLegacyDecodeNoise(value);
}

export type WorkspaceOpenIntent =
  | { kind: "agent"; agentId: string }
  | { kind: "terminal"; terminalId: string }
  | { kind: "file"; path: string }
  | { kind: "draft"; draftId: string }
  | { kind: "setup"; workspaceId: string };

export function parseWorkspaceOpenIntent(
  value: string | null | undefined,
): WorkspaceOpenIntent | null {
  const normalized = trimNonEmpty(value);
  if (!normalized) {
    return null;
  }

  const separator = normalized.indexOf(":");
  if (separator <= 0 || separator >= normalized.length - 1) {
    return null;
  }

  const kind = normalized.slice(0, separator);
  const payload = trimNonEmpty(normalized.slice(separator + 1));
  if (!payload) {
    return null;
  }

  if (kind === "agent") {
    return { kind: "agent", agentId: payload };
  }
  if (kind === "terminal") {
    return { kind: "terminal", terminalId: payload };
  }
  if (kind === "draft") {
    return { kind: "draft", draftId: payload };
  }
  if (kind === "file") {
    const decodedPath = decodeFilePathFromPathSegment(payload);
    if (!decodedPath) {
      return null;
    }
    return { kind: "file", path: decodedPath };
  }
  if (kind === "setup") {
    const workspaceId = decodeWorkspaceIdFromPathSegment(payload);
    if (!workspaceId) {
      return null;
    }
    return { kind: "setup", workspaceId };
  }

  return null;
}

export function parseHostWorkspaceOpenIntentFromPathname(
  pathname: string,
): WorkspaceOpenIntent | null {
  return parseWorkspaceOpenIntent(getHostWorkspaceOpenParamFromPathname(pathname));
}

export function getHostWorkspaceOpenParamFromPathname(pathname: string): string | null {
  const search = extractSearch(pathname);
  if (!search) {
    return null;
  }
  const open = new URLSearchParams(search).get("open");
  return parseWorkspaceOpenIntent(open) ? open : null;
}

export function encodeWorkspaceIdForPathSegment(workspaceId: string): string {
  const normalized = trimNonEmpty(workspaceId);
  if (!normalized) {
    return "";
  }
  const id = normalizeWorkspaceId(normalized);
  if (isUrlSafeWorkspaceId(id)) {
    return id;
  }
  return `${BASE64_WORKSPACE_ID_PREFIX}${toBase64UrlNoPad(id)}`;
}

export function decodeWorkspaceIdFromPathSegment(workspaceIdSegment: string): string | null {
  const normalizedSegment = trimNonEmpty(workspaceIdSegment);
  if (!normalizedSegment) {
    return null;
  }

  const decoded = trimNonEmpty(decodeSegment(normalizedSegment));
  if (!decoded) {
    return null;
  }

  if (decoded.startsWith(BASE64_WORKSPACE_ID_PREFIX)) {
    const encodedPayload = decoded.slice(BASE64_WORKSPACE_ID_PREFIX.length);
    const prefixedDecoded =
      tryDecodeBase64UrlNoPadUtf8(encodedPayload) ?? decodeBase64UrlNoPadUtf8(encodedPayload);
    return prefixedDecoded ? normalizeWorkspaceId(prefixedDecoded) : null;
  }

  // COMPAT(legacyPathWorkspaceId): IDs were path-shaped before v0.1.95. Remove when deep-link floor >= v0.2.0.
  const base64Decoded = tryDecodeBase64UrlNoPadUtf8(decoded);
  if (base64Decoded && isCleanLegacyPathDecode(base64Decoded)) {
    return normalizeWorkspaceId(base64Decoded);
  }

  const relaxedBase64Decoded = decodeBase64UrlNoPadUtf8(decoded);
  if (relaxedBase64Decoded && isCleanLegacyPathDecode(relaxedBase64Decoded)) {
    return normalizeWorkspaceId(relaxedBase64Decoded);
  }

  return normalizeWorkspaceId(decoded);
}

export function encodeFilePathForPathSegment(filePath: string): string {
  const normalized = trimNonEmpty(filePath);
  if (!normalized) {
    return "";
  }
  return toBase64UrlNoPad(normalized);
}

export function decodeFilePathFromPathSegment(filePathSegment: string): string | null {
  const normalizedSegment = trimNonEmpty(filePathSegment);
  if (!normalizedSegment) {
    return null;
  }
  const decoded = trimNonEmpty(decodeSegment(normalizedSegment));
  if (!decoded) {
    return null;
  }
  return tryDecodeBase64UrlNoPadUtf8(decoded);
}

export function parseServerIdFromPathname(pathname: string): string | null {
  const pathOnly = stripSearchAndHash(pathname);
  const match = pathOnly.match(/^\/h\/([^/]+)(?:\/|$)/);
  if (!match) {
    return null;
  }
  const raw = match[1];
  if (!raw) {
    return null;
  }
  return trimNonEmpty(decodeSegment(raw));
}

export function parseHostAgentRouteFromPathname(
  pathname: string,
): { serverId: string; agentId: string } | null {
  const pathOnly = stripSearchAndHash(pathname);
  const match = pathOnly.match(/^\/h\/([^/]+)\/agent\/([^/]+)(?:\/|$)/);
  if (!match) {
    return null;
  }

  const [, encodedServerId, encodedAgentId] = match;
  if (!encodedServerId || !encodedAgentId) {
    return null;
  }

  const serverId = trimNonEmpty(decodeSegment(encodedServerId));
  const agentId = trimNonEmpty(decodeSegment(encodedAgentId));
  if (!serverId || !agentId) {
    return null;
  }

  return { serverId, agentId };
}

export function parseHostWorkspaceRouteFromPathname(
  pathname: string,
): { serverId: string; workspaceId: string } | null {
  const pathOnly = stripSearchAndHash(pathname);
  const match = pathOnly.match(/^\/h\/([^/]+)\/workspace\/([^/]+)\/?$/);
  if (!match) {
    return null;
  }

  const serverId = trimNonEmpty(decodeSegment(match[1]));
  if (!serverId) {
    return null;
  }

  const rawWorkspaceId = match[2];
  const workspaceId = decodeWorkspaceIdFromPathSegment(rawWorkspaceId);
  if (!workspaceId) {
    return null;
  }
  return { serverId, workspaceId };
}

export function stripHostWorkspaceRouteEchoSearch(route: string): string {
  const pathname = stripSearchAndHash(route);
  const selection = parseHostWorkspaceRouteFromPathname(pathname);
  const search = extractSearch(route);
  if (!selection || !search) {
    return route;
  }

  const params = new URLSearchParams(search);
  let didStrip = false;

  const serverId = params.get("serverId");
  if (serverId && trimNonEmpty(decodeSegment(serverId)) === selection.serverId) {
    params.delete("serverId");
    didStrip = true;
  }

  const workspaceId = params.get("workspaceId");
  if (workspaceId && decodeWorkspaceIdFromPathSegment(workspaceId) === selection.workspaceId) {
    params.delete("workspaceId");
    didStrip = true;
  }

  if (params.get("pop") === "true") {
    params.delete("pop");
    didStrip = true;
  }

  if (!didStrip) {
    return route;
  }

  const nextSearch = params.toString();
  const nextQuery = nextSearch ? `?${nextSearch}` : "";
  return `${pathname}${nextQuery}${extractHash(route)}`;
}

export function buildHostWorkspaceRoute(serverId: string, workspaceId: string) {
  const normalizedServerId = trimNonEmpty(serverId);
  const normalizedWorkspaceId = trimNonEmpty(workspaceId);
  if (!normalizedServerId || !normalizedWorkspaceId) {
    return "/" as const;
  }
  const encodedWorkspaceId = encodeWorkspaceIdForPathSegment(normalizedWorkspaceId);
  if (!encodedWorkspaceId) {
    return "/" as const;
  }
  return `/h/${encodeSegment(normalizedServerId)}/workspace/${encodeSegment(encodedWorkspaceId)}` as const;
}

export function buildHostWorkspaceOpenRoute(
  serverId: string,
  workspaceId: string,
  openIntent: string,
) {
  const base = buildHostWorkspaceRoute(serverId, workspaceId);
  const normalizedOpenIntent = trimNonEmpty(openIntent);
  if (base === "/" || !normalizedOpenIntent) {
    return base;
  }
  return `${base}?open=${encodeURIComponent(normalizedOpenIntent)}` as const;
}

export function buildHostAgentDetailRoute(serverId: string, agentId: string, workspaceId?: string) {
  const normalizedWorkspaceId = trimNonEmpty(workspaceId);
  if (normalizedWorkspaceId) {
    const normalizedAgentId = trimNonEmpty(agentId);
    if (!normalizedAgentId) {
      return "/" as const;
    }
    return buildHostWorkspaceOpenRoute(
      serverId,
      normalizedWorkspaceId,
      `agent:${normalizedAgentId}`,
    );
  }
  const normalizedServerId = trimNonEmpty(serverId);
  const normalizedAgentId = trimNonEmpty(agentId);
  if (!normalizedServerId || !normalizedAgentId) {
    return "/" as const;
  }
  return buildAgentDeepLinkRoute({
    serverId: normalizedServerId,
    agentId: normalizedAgentId,
  });
}

export function buildHostRootRoute(serverId: string) {
  const normalized = trimNonEmpty(serverId);
  if (!normalized) {
    return "/" as const;
  }
  return `/h/${encodeSegment(normalized)}` as const;
}

export function buildSchedulesRoute() {
  return "/schedules" as const;
}

export function buildPluginsRoute() {
  return "/plugins" as const;
}

interface NewWorkspaceRouteOptions {
  serverId?: string;
  sourceDirectory?: string;
  displayName?: string;
  projectId?: string;
  draftId?: string;
  /** Starts the workspace with no project. */
  noProject?: boolean;
}

function buildNewWorkspaceSearch(options: NewWorkspaceRouteOptions): string {
  const params = new URLSearchParams();
  const serverId = trimNonEmpty(options.serverId);
  if (serverId) {
    params.set("serverId", serverId);
  }
  if (options.sourceDirectory) {
    params.set("dir", options.sourceDirectory);
  }
  if (options.displayName) {
    params.set("name", options.displayName);
  }
  if (options.projectId) {
    params.set("projectId", options.projectId);
  }
  if (options.draftId) {
    params.set("draftId", options.draftId);
  }
  if (options.noProject) {
    params.set("noProject", "1");
  }
  return params.toString();
}

export function buildNewWorkspaceRoute(options: NewWorkspaceRouteOptions = {}) {
  const query = buildNewWorkspaceSearch(options);
  if (!query) {
    return "/new" as const;
  }
  return `/new?${query}` as const;
}

export type KnownHostRouteResolution =
  | { kind: "render" }
  | { kind: "redirect"; href: ReturnType<typeof buildNewWorkspaceRoute> | "/welcome" };

export function resolveKnownHostRoute(input: {
  routeServerId: string | null | undefined;
  hosts: readonly { serverId: string }[];
}): KnownHostRouteResolution {
  const routeServerId = trimNonEmpty(input.routeServerId);
  if (routeServerId && input.hosts.some((host) => host.serverId === routeServerId)) {
    return { kind: "render" };
  }

  const fallbackServerId = input.hosts[0]?.serverId;
  if (fallbackServerId) {
    return { kind: "redirect", href: buildNewWorkspaceRoute({ serverId: fallbackServerId }) };
  }

  return { kind: "redirect", href: "/welcome" };
}

export const SETTINGS_SECTION_SLUGS = INTERNAL_SETTINGS_SECTION_SLUGS;

export type SettingsSectionSlug = InternalSettingsSectionSlug;

const LEGACY_SETTINGS_SECTION_SLUGS: Record<string, SettingsSectionSlug> = {
  terminal: "chat",
  browser: "chat",
  editor: "chat",
  files: "chat",
  integrations: "general",
  permissions: "notifications",
  diagnostics: "about",
};

export function isSettingsSectionSlug(value: string): value is SettingsSectionSlug {
  return (SETTINGS_SECTION_SLUGS as readonly string[]).includes(value);
}

export function normalizeSettingsSectionSlug(value: string): SettingsSectionSlug | null {
  if (isSettingsSectionSlug(value)) {
    return value;
  }
  return LEGACY_SETTINGS_SECTION_SLUGS[value] ?? null;
}

export const HOST_SECTION_SLUGS = [
  "providers",
  "agent-profiles",
  "tools",
  "projects",
  "workspaces",
  "voice",
  "usage",
  "terminals",
  "plugins",
  "devices",
  "mcp-server",
  "daemon",
] as const;

export type HostSectionSlug = (typeof HOST_SECTION_SLUGS)[number];

const LEGACY_HOST_SECTION_SLUGS: Record<string, HostSectionSlug> = {
  "pair-device": "devices",
  agents: "tools",
  orchestration: "tools",
  metadata: "workspaces",
  host: "daemon",
};

export function isHostSectionSlug(value: string): value is HostSectionSlug {
  return (HOST_SECTION_SLUGS as readonly string[]).includes(value);
}

export function normalizeHostSectionSlug(value: string): HostSectionSlug | null {
  if (isHostSectionSlug(value)) {
    return value;
  }
  return LEGACY_HOST_SECTION_SLUGS[value] ?? null;
}

export function isPluginsPathname(pathname: string): boolean {
  return pathname === "/plugins" || pathname.startsWith("/plugins/");
}

export function isSettingsPathname(pathname: string | null | undefined): boolean {
  return pathname === "/settings" || Boolean(pathname?.startsWith("/settings/"));
}

export function buildSettingsRoute() {
  return "/settings" as const;
}

export function buildSettingsSectionRoute(section: SettingsSectionSlug) {
  return `/settings/${section}` as const;
}

export function buildClientHostSettingsRoute(serverId: string) {
  const normalized = trimNonEmpty(serverId);
  if (!normalized) {
    throw new Error("buildClientHostSettingsRoute requires a non-empty serverId");
  }
  return `/settings/device-hosts/${encodeSegment(normalized)}` as const;
}

/** Whether the path is one of the settings pages about this host. */
export function isHostSettingsPathname(pathname: string, serverId: string): boolean {
  return (
    pathname === buildClientHostSettingsRoute(serverId) ||
    pathname.startsWith(`${buildSettingsHostRoute(serverId)}/`)
  );
}

export function buildSettingsHostRoute(serverId: string) {
  const normalized = trimNonEmpty(serverId);
  if (!normalized) {
    throw new Error("buildSettingsHostRoute requires a non-empty serverId");
  }
  return `/settings/hosts/${encodeSegment(normalized)}` as const;
}

export function buildSettingsHostSectionRoute(serverId: string, section: HostSectionSlug) {
  const normalized = trimNonEmpty(serverId);
  if (!normalized) {
    throw new Error("buildSettingsHostSectionRoute requires a non-empty serverId");
  }
  return `/settings/hosts/${encodeSegment(normalized)}/${section}` as const;
}

export function buildProjectsSettingsRoute(serverId: string) {
  const normalized = trimNonEmpty(serverId);
  if (!normalized) {
    throw new Error("buildProjectsSettingsRoute requires a non-empty serverId");
  }
  return `/settings/hosts/${encodeSegment(normalized)}/projects` as const;
}

export function buildProjectSettingsRoute(serverId: string, projectId: string) {
  if (!serverId.trim() || !projectId.trim()) {
    throw new Error("buildProjectSettingsRoute requires a serverId and projectId");
  }
  return `/settings/hosts/${encodeSegment(serverId)}/projects/${encodeSegment(projectId)}` as const;
}

export function buildProviderSettingsRoute(serverId: string, providerId: string) {
  if (!serverId.trim() || !providerId.trim()) {
    throw new Error("buildProviderSettingsRoute requires a serverId and providerId");
  }
  return `/settings/hosts/${encodeSegment(serverId)}/providers/${encodeSegment(providerId)}` as const;
}

// A URL reads an empty, "." or ".." segment as navigation, encoded or not. Those ids are written
// behind a "~", and so is any id that already looks escaped.
const ESCAPED_PROFILE_ID_PATTERN = /^~*\.{0,2}$/;

/**
 * A null `profileId` is the page for a new profile. A stored id can be any string, so the new
 * profile's path sits outside the collection that ids are appended to.
 */
export function buildAgentProfileSettingsRoute(serverId: string, profileId: string | null) {
  if (!serverId.trim()) {
    throw new Error("buildAgentProfileSettingsRoute requires a serverId");
  }
  const host = `/settings/hosts/${encodeSegment(serverId)}` as const;
  if (profileId === null) {
    return `${host}/new-agent-profile` as const;
  }
  const segment = ESCAPED_PROFILE_ID_PATTERN.test(profileId) ? `~${profileId}` : profileId;
  return `${host}/agent-profiles/${encodeSegment(segment)}` as const;
}

/** The stored id named by the decoded segment of a route built above. */
export function agentProfileIdFromRouteSegment(segment: string): string {
  const escaped = segment.startsWith("~") && ESCAPED_PROFILE_ID_PATTERN.test(segment);
  return escaped ? segment.slice(1) : segment;
}

export function normalizeProjectSettingsRouteId(value: string | string[] | undefined): string {
  const id = Array.isArray(value) ? value[0] : value;
  return typeof id === "string" ? id : "";
}
