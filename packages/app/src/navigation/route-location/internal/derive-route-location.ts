import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import {
  isPluginsPathname,
  isSettingsPathname,
  parseHostWorkspaceRouteFromPathname,
  parseServerIdFromPathname,
} from "@/utils/host-routes";
import { parseWorkspaceRef, type WorkspaceRef } from "@/workspace/ref";

const INTERNAL_SLOT_NAME = "__root";
const NOT_FOUND_ROUTE_NAME = "+not-found";
const SITEMAP_ROUTE_NAME = "_sitemap";
const STARTUP_HOST_INDEX_PATTERN = /^\/h\/[^/]+\/?$/;

const EMPTY_PARAMS: Readonly<Record<string, unknown>> = Object.freeze({});

export interface RouteLocation {
  readonly pathname: string;
  readonly rootRouteKey: string | null;
  readonly focusedRouteName: string | null;
  readonly focusedParams: Readonly<Record<string, unknown>>;
  readonly routeServerId: string | null;
  readonly activeWorkspace: ActiveWorkspaceSelection | null;
  readonly activeWorkspaceRef: WorkspaceRef | null;
  readonly isWorkspaceRoute: boolean;
  readonly isSettingsRoute: boolean;
  readonly isSettingsRoot: boolean;
  readonly isNewWorkspaceRoute: boolean;
  readonly isSchedulesRoute: boolean;
  readonly isPluginsRoute: boolean;
  readonly atStartupIndex: boolean;
}

export const EMPTY_ROUTE_LOCATION: RouteLocation = Object.freeze({
  pathname: "/",
  rootRouteKey: null,
  focusedRouteName: null,
  focusedParams: EMPTY_PARAMS,
  routeServerId: null,
  activeWorkspace: null,
  activeWorkspaceRef: null,
  isWorkspaceRoute: false,
  isSettingsRoute: false,
  isSettingsRoot: false,
  isNewWorkspaceRoute: false,
  isSchedulesRoute: false,
  isPluginsRoute: false,
  atStartupIndex: true,
});

export interface NavigationRouteLike {
  readonly key?: unknown;
  readonly name?: unknown;
  readonly path?: unknown;
  readonly params?: unknown;
  readonly state?: unknown;
}

export interface NavigationStateLike {
  readonly key?: unknown;
  readonly index?: unknown;
  readonly routes?: unknown;
}

const derivedLocationCache = new WeakMap<object, RouteLocation>();

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNavigationStateLike(value: unknown): value is NavigationStateLike {
  return isRecord(value) && Array.isArray(value.routes) && value.routes.length > 0;
}

/**
 * Resolves the focused route at one level of a React Navigation state tree using React
 * Navigation's canonical index rule (`index ?? 0`, matching `findFocusedRoute` and Expo Router's
 * `getRouteInfoFromState`). Shared across route-location projection and imperative dispatch.
 */
export function getFocusedRouteFromNavigationState(state: unknown): NavigationRouteLike | null {
  if (!isNavigationStateLike(state)) {
    return null;
  }
  const routes = state.routes as readonly unknown[];
  const rawIndex = state.index;
  const index =
    typeof rawIndex === "number" &&
    Number.isInteger(rawIndex) &&
    rawIndex >= 0 &&
    rawIndex < routes.length
      ? rawIndex
      : 0;
  const candidate = routes[index];
  return isRecord(candidate) ? (candidate as NavigationRouteLike) : null;
}

function decodeParamValue(value: unknown): unknown {
  if (typeof value === "string") {
    return safeDecodeURIComponent(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? safeDecodeURIComponent(item) : item));
  }
  return value;
}

function mergeRouteParams(target: Record<string, unknown>, params: unknown): void {
  if (!isRecord(params)) return;
  for (const [key, value] of Object.entries(params)) {
    if (key === "screen" || key === "params") continue;
    target[key] = decodeParamValue(value);
  }
}

function encodePathSegment(value: unknown): string {
  return encodeURIComponent(String(value));
}

function buildPathnameFromSegments(
  segments: readonly string[],
  params: Readonly<Record<string, unknown>>,
): string {
  const normalizedSegments = [...segments];
  if (normalizedSegments[normalizedSegments.length - 1] === "index") {
    normalizedSegments.pop();
  }

  const resolved = normalizedSegments
    .filter((segment) => segment.length > 0 && !(segment.startsWith("(") && segment.endsWith(")")))
    .flatMap((segment): string[] => {
      if (segment === NOT_FOUND_ROUTE_NAME) {
        const notFound = params["not-found"];
        if (notFound === undefined) return [];
        if (Array.isArray(notFound)) {
          return notFound.map((part) => encodePathSegment(part));
        }
        return [encodePathSegment(notFound)];
      }
      if (segment.startsWith("[...") && segment.endsWith("]")) {
        let paramName = segment.slice(4, -1);
        if (paramName.endsWith("?")) {
          paramName = paramName.slice(0, -1);
        }
        const values = params[paramName];
        if (!Array.isArray(values)) {
          return values ? [encodePathSegment(values)] : [];
        }
        return values.map((part) => encodePathSegment(part));
      }
      if (segment.startsWith("[") && segment.endsWith("]")) {
        const paramName = segment.slice(1, -1);
        const value = params[paramName];
        return value !== undefined && value !== null && String(value).length > 0
          ? [encodePathSegment(value)]
          : [];
      }
      return [segment];
    });

  return resolved.length > 0 ? `/${resolved.join("/")}` : "/";
}

function normalizePathname(rawPathname: string): string {
  const queryIndex = rawPathname.indexOf("?");
  const hashIndex = rawPathname.indexOf("#");
  const end = [queryIndex, hashIndex]
    .filter((index) => index >= 0)
    .reduce((min, index) => Math.min(min, index), rawPathname.length);
  const pathOnly = rawPathname.slice(0, end);
  if (!pathOnly) return "/";
  return pathOnly.startsWith("/") ? pathOnly : `/${pathOnly}`;
}

export function deriveRouteLocationFromPathname(
  rawPathname: string,
  options?: {
    rootRouteKey?: string | null;
    focusedRouteName?: string | null;
    focusedParams?: Readonly<Record<string, unknown>>;
  },
): RouteLocation {
  const pathname = normalizePathname(rawPathname);
  const routeServerId = parseServerIdFromPathname(pathname);
  const activeWorkspace = parseHostWorkspaceRouteFromPathname(pathname);
  const activeWorkspaceRef = activeWorkspace ? parseWorkspaceRef(activeWorkspace) : null;
  const isSettingsRoute = isSettingsPathname(pathname);
  const isSettingsRoot = pathname === "/settings";
  const isNewWorkspaceRoute = pathname === "/new";
  const isSchedulesRoute = pathname === "/schedules";
  const isPluginsRoute = isPluginsPathname(pathname);
  const atStartupIndex = pathname === "/" || STARTUP_HOST_INDEX_PATTERN.test(pathname);

  return {
    pathname,
    rootRouteKey: options?.rootRouteKey ?? null,
    focusedRouteName: options?.focusedRouteName ?? null,
    focusedParams: options?.focusedParams ?? EMPTY_PARAMS,
    routeServerId,
    activeWorkspace,
    activeWorkspaceRef,
    isWorkspaceRoute: activeWorkspace !== null,
    isSettingsRoute,
    isSettingsRoot,
    isNewWorkspaceRoute,
    isSchedulesRoute,
    isPluginsRoute,
    atStartupIndex,
  };
}

function deriveSpecialTopRouteLocation(
  topRoute: NavigationRouteLike,
  topName: string,
): RouteLocation {
  let path = `/${topName}`;
  if (typeof topRoute.path === "string" && topRoute.path.length > 0) {
    path = topRoute.path;
  } else if (topName === NOT_FOUND_ROUTE_NAME) {
    path = "/";
  }
  return deriveRouteLocationFromPathname(path, {
    rootRouteKey: typeof topRoute.key === "string" ? topRoute.key : null,
    focusedRouteName: topName,
    focusedParams: EMPTY_PARAMS,
  });
}

function resolveInitialWalkState(
  rootState: NavigationStateLike,
  topRoute: NavigationRouteLike,
  topName: string | null,
): NavigationStateLike | null {
  if (topName !== INTERNAL_SLOT_NAME) {
    return rootState;
  }
  return isNavigationStateLike(topRoute.state) ? topRoute.state : null;
}

function normalizeRouteSegmentName(name: string): string {
  return name.startsWith("/") ? name.slice(1) : name;
}

function appendUnhydratedNestedScreenSegments(
  initialParams: unknown,
  segments: string[],
  mergedParams: Record<string, unknown>,
  fallbackFocusedRouteName: string | null,
): string | null {
  // When a newly pushed nested navigator hasn't mounted yet, `route.state` is absent and
  // React Navigation carries the target screen & params inside `route.params.screen` / `params`.
  let focusedRouteName = fallbackFocusedRouteName;
  let nestedParams: unknown = initialParams;
  while (isRecord(nestedParams) && typeof nestedParams.screen === "string") {
    const screenName = normalizeRouteSegmentName(nestedParams.screen);
    focusedRouteName = screenName;
    segments.push(...screenName.split("/"));
    if (isRecord(nestedParams.params)) {
      mergeRouteParams(mergedParams, nestedParams.params);
      nestedParams = nestedParams.params;
    } else {
      nestedParams = undefined;
    }
  }
  return focusedRouteName;
}

/**
 * Pure projection from a React Navigation root state tree to a `RouteLocation`.
 *
 * Mirrors Expo Router's segment substitution (handling both hydrated nested `route.state`
 * and newly pushed unhydrated `route.params.screen` / `route.params.params`), and works
 * identically with or without Expo Router's `__root` slot wrapper.
 */
export function deriveRouteLocationFromRootState(rootState: unknown): RouteLocation {
  if (!isNavigationStateLike(rootState)) {
    return EMPTY_ROUTE_LOCATION;
  }

  const cached = derivedLocationCache.get(rootState);
  if (cached) {
    return cached;
  }

  const topRoute = getFocusedRouteFromNavigationState(rootState);
  if (!topRoute) {
    return EMPTY_ROUTE_LOCATION;
  }

  const topName = typeof topRoute.name === "string" ? topRoute.name : null;
  if (topName === NOT_FOUND_ROUTE_NAME || topName === SITEMAP_ROUTE_NAME) {
    const result = deriveSpecialTopRouteLocation(topRoute, topName);
    derivedLocationCache.set(rootState, result);
    return result;
  }

  let currentState = resolveInitialWalkState(rootState, topRoute, topName);
  let rootRouteKey: string | null =
    topName === INTERNAL_SLOT_NAME && typeof topRoute.key === "string" ? topRoute.key : null;
  let hasCapturedStackRootKey = false;
  let lastRoute: NavigationRouteLike = topRoute;
  let focusedRouteName: string | null = topName === INTERNAL_SLOT_NAME ? null : topName;
  const segments: string[] = [];
  const mergedParams: Record<string, unknown> = {};

  if (topName === INTERNAL_SLOT_NAME && !currentState) {
    mergeRouteParams(mergedParams, topRoute.params);
  }

  while (currentState) {
    const route = getFocusedRouteFromNavigationState(currentState);
    if (!route) break;
    lastRoute = route;
    if (!hasCapturedStackRootKey && typeof route.key === "string") {
      rootRouteKey = route.key;
      hasCapturedStackRootKey = true;
    }
    mergeRouteParams(mergedParams, route.params);
    if (typeof route.name === "string") {
      const normalizedName = normalizeRouteSegmentName(route.name);
      focusedRouteName = normalizedName;
      segments.push(...normalizedName.split("/"));
    }
    currentState = isNavigationStateLike(route.state) ? route.state : null;
  }

  focusedRouteName = appendUnhydratedNestedScreenSegments(
    lastRoute.params,
    segments,
    mergedParams,
    focusedRouteName,
  );

  const pathname = buildPathnameFromSegments(segments, mergedParams);
  const result = deriveRouteLocationFromPathname(pathname, {
    rootRouteKey,
    focusedRouteName,
    focusedParams: Object.keys(mergedParams).length > 0 ? mergedParams : EMPTY_PARAMS,
  });

  derivedLocationCache.set(rootState, result);
  return result;
}
