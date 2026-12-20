import nodePath from "node:path";
import type { z } from "zod";
import type { SessionScope, SessionScopeSchema } from "@getpaseo/protocol/session-scope";
import {
  expandTilde,
  isPathInsideRoot,
  looksLikeDefiniteWindowsPath,
  normalizePathForComparison,
  normalizePathForIdentity,
} from "../../utils/path.js";

export type { SessionScope };

/** Compiled in-memory representation of {@link SessionScope} for O(1)/boundary-safe checks. */
export interface NormalizedSessionScope {
  readonly projectIds?: ReadonlySet<string>;
  readonly workspaceIds?: ReadonlySet<string>;
  readonly pathPrefixes?: readonly string[];
}

export interface ProjectScopeTarget {
  readonly id: string;
  readonly path?: string | null;
  /** Required when `workspaceIds` is set without `projectIds`: true if project owns an allowed workspace. */
  readonly hasAllowedWorkspace?: boolean;
}

export interface WorkspaceScopeTarget {
  readonly id: string;
  readonly projectId?: string | null;
  readonly cwd?: string | null;
}

export interface ScopedLocationTarget {
  readonly workspaceId?: string | null;
  readonly projectId?: string | null;
  readonly cwd?: string | null;
}

export type WireSessionScope = z.infer<typeof SessionScopeSchema>;

/**
 * Canonicalizes a scope prefix or candidate path for boundary-aware containment checks.
 *
 * Resolves `~`, relative segments (`..`, `.`), trailing separators (except root), and symlinks
 * or Windows junctions through the deepest existing ancestor so missing targets under a linked
 * parent cannot escape.
 */
export function normalizeScopePath(raw: string): string {
  const expanded = expandTilde(raw);
  if (process.platform !== "win32" && looksLikeDefiniteWindowsPath(expanded)) {
    return normalizePathForComparison(expanded, true);
  }
  const absolute = nodePath.isAbsolute(expanded) ? expanded : nodePath.resolve(expanded);
  return normalizePathForIdentity(absolute);
}

/** Returns true when `candidate` equals `prefix` or lies strictly underneath it on a path boundary. */
export function isPathWithinScopePrefix(prefix: string, candidate: string): boolean {
  return isPathInsideRoot(normalizeScopePath(prefix), normalizeScopePath(candidate));
}

function deduplicatePrefixes(prefixes: readonly string[]): string[] {
  const unique = [...new Set(prefixes.map(normalizeScopePath))].sort();
  const kept: string[] = [];
  for (const candidate of unique) {
    if (kept.some((existing) => isPathInsideRoot(existing, candidate))) {
      continue;
    }
    kept.push(candidate);
  }
  return kept;
}

function cloneScope(scope: SessionScope): WireSessionScope {
  return {
    ...(scope.projectIds !== undefined ? { projectIds: [...new Set(scope.projectIds)] } : {}),
    ...(scope.workspaceIds !== undefined ? { workspaceIds: [...new Set(scope.workspaceIds)] } : {}),
    ...(scope.pathPrefixes !== undefined
      ? { pathPrefixes: deduplicatePrefixes(scope.pathPrefixes) }
      : {}),
  };
}

function intersectIdLists(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): string[] | undefined {
  if (left === undefined) return right === undefined ? undefined : [...new Set(right)];
  if (right === undefined) return [...new Set(left)];
  const rightSet = new Set(right);
  return [...new Set(left.filter((id) => rightSet.has(id)))];
}

function intersectPathPrefixes(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): string[] | undefined {
  if (left === undefined) {
    return right === undefined ? undefined : deduplicatePrefixes(right);
  }
  if (right === undefined) {
    return deduplicatePrefixes(left);
  }
  const leftNormalized = deduplicatePrefixes(left);
  const rightNormalized = deduplicatePrefixes(right);
  if (leftNormalized.length === 0 || rightNormalized.length === 0) {
    return [];
  }
  const intersection: string[] = [];
  for (const a of leftNormalized) {
    for (const b of rightNormalized) {
      if (isPathInsideRoot(a, b)) {
        intersection.push(b);
      } else if (isPathInsideRoot(b, a)) {
        intersection.push(a);
      }
    }
  }
  return deduplicatePrefixes(intersection);
}

/**
 * Monotonically intersects two optional `SessionScope` objects.
 *
 * - Omitted (`undefined`) dimension is unrestricted on that dimension.
 * - Empty array (`[]`) matches nothing on that dimension (fail-closed).
 * - Intersecting two scopes can only narrow access, never widen it.
 */
export function intersectSessionScopes(
  current: SessionScope | undefined,
  next: SessionScope | undefined,
): SessionScope | undefined {
  if (current === undefined) {
    return next === undefined ? undefined : cloneScope(next);
  }
  if (next === undefined) {
    return cloneScope(current);
  }
  const projectIds = intersectIdLists(current.projectIds, next.projectIds);
  const workspaceIds = intersectIdLists(current.workspaceIds, next.workspaceIds);
  const pathPrefixes = intersectPathPrefixes(current.pathPrefixes, next.pathPrefixes);
  return {
    ...(projectIds !== undefined ? { projectIds } : {}),
    ...(workspaceIds !== undefined ? { workspaceIds } : {}),
    ...(pathPrefixes !== undefined ? { pathPrefixes } : {}),
  };
}

/** Returns a plain wire-safe copy of a `SessionScope`, or null when unrestricted. */
export function toWireSessionScope(scope: SessionScope | undefined): WireSessionScope | null {
  return scope === undefined ? null : cloneScope(scope);
}

/** Returns a wire-safe copy of an already-normalized scope without re-canonicalizing prefixes. */
export function normalizedScopeToWire(
  scope: NormalizedSessionScope | undefined,
): WireSessionScope | null {
  if (!scope) return null;
  return {
    ...(scope.projectIds !== undefined ? { projectIds: [...scope.projectIds] } : {}),
    ...(scope.workspaceIds !== undefined ? { workspaceIds: [...scope.workspaceIds] } : {}),
    ...(scope.pathPrefixes !== undefined ? { pathPrefixes: [...scope.pathPrefixes] } : {}),
  };
}

/** Compiles a `SessionScope` into normalized lookup structures for hot-path enforcement. */
export function normalizeSessionScope(
  scope: SessionScope | null | undefined,
): NormalizedSessionScope | undefined {
  if (!scope) return undefined;
  return {
    ...(scope.projectIds !== undefined ? { projectIds: new Set(scope.projectIds) } : {}),
    ...(scope.workspaceIds !== undefined ? { workspaceIds: new Set(scope.workspaceIds) } : {}),
    ...(scope.pathPrefixes !== undefined
      ? { pathPrefixes: deduplicatePrefixes(scope.pathPrefixes) }
      : {}),
  };
}

export function scopeAllowsPath(
  scope: NormalizedSessionScope | undefined,
  candidatePath: string,
): boolean {
  if (!scope || scope.pathPrefixes === undefined) return true;
  if (scope.pathPrefixes.length === 0) return false;
  const normalizedCandidate = normalizeScopePath(candidatePath);
  return scope.pathPrefixes.some((prefix) => isPathInsideRoot(prefix, normalizedCandidate));
}

export function scopeAllowsProject(
  scope: NormalizedSessionScope | undefined,
  project: ProjectScopeTarget,
): boolean {
  if (!scope) return true;
  if (scope.projectIds !== undefined && !scope.projectIds.has(project.id)) return false;
  if (scope.pathPrefixes !== undefined) {
    if (!project.path || !scopeAllowsPath(scope, project.path)) return false;
  }
  if (scope.workspaceIds !== undefined && scope.projectIds === undefined) {
    if (!project.hasAllowedWorkspace) return false;
  }
  return true;
}

export function scopeAllowsWorkspace(
  scope: NormalizedSessionScope | undefined,
  workspace: WorkspaceScopeTarget,
): boolean {
  if (!scope) return true;
  if (scope.workspaceIds !== undefined && !scope.workspaceIds.has(workspace.id)) return false;
  if (scope.projectIds !== undefined) {
    if (!workspace.projectId || !scope.projectIds.has(workspace.projectId)) return false;
  }
  if (scope.pathPrefixes !== undefined) {
    if (!workspace.cwd || !scopeAllowsPath(scope, workspace.cwd)) return false;
  }
  return true;
}

export function scopeAllowsLocation(
  scope: NormalizedSessionScope | undefined,
  target: ScopedLocationTarget,
): boolean {
  if (!scope) return true;
  if (scope.workspaceIds !== undefined) {
    if (!target.workspaceId || !scope.workspaceIds.has(target.workspaceId)) return false;
  }
  if (scope.projectIds !== undefined) {
    if (!target.projectId || !scope.projectIds.has(target.projectId)) return false;
  }
  if (scope.pathPrefixes !== undefined) {
    if (!target.cwd || !scopeAllowsPath(scope, target.cwd)) return false;
  }
  return true;
}
