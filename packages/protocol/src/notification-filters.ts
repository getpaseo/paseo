import { z } from "zod";

export type NotificationMetadataValue = string | number | boolean;

export interface NotificationMetadataMatcher {
  /** Top-level metadata key on the workspace or agent. */
  key: string;
  /** Optional nested object path inside `metadata[key]`. */
  path?: string[];
  /** Primitive values matched at the resolved metadata location. */
  values: NotificationMetadataValue[];
}

export interface ClientNotificationFilter {
  mode: "all" | "selected";
  /** Logical OR across matchers against workspace metadata, falling back to agent metadata. */
  matchers: NotificationMetadataMatcher[];
  /** Whether entities with no non-null value at any matcher path match in `selected` mode. */
  includeMissing: boolean;
}

export const NotificationMetadataValueSchema = z.union([z.string(), z.number(), z.boolean()]);

export const NotificationMetadataMatcherSchema = z.object({
  key: z.string().min(1),
  path: z.array(z.string().min(1)).optional(),
  values: z.array(NotificationMetadataValueSchema).optional(),
});

export const ClientNotificationFilterWireSchema = z.object({
  mode: z.enum(["all", "selected"]).optional(),
  matchers: z.array(NotificationMetadataMatcherSchema).optional(),
  includeMissing: z.boolean().optional(),
});

export type ClientNotificationFilterInput = z.input<typeof ClientNotificationFilterWireSchema>;

export const DEFAULT_CLIENT_NOTIFICATION_FILTER: ClientNotificationFilter = {
  mode: "all",
  matchers: [],
  includeMissing: false,
};

function isNotificationMetadataValue(value: unknown): value is NotificationMetadataValue {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean"
  );
}

function compareValues(left: NotificationMetadataValue, right: NotificationMetadataValue): number {
  const leftType = typeof left;
  const rightType = typeof right;
  if (leftType !== rightType) {
    return leftType.localeCompare(rightType);
  }
  return String(left).localeCompare(String(right));
}

function normalizeMatcherValues(raw: unknown): NotificationMetadataValue[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const unique = new Map<string, NotificationMetadataValue>();
  for (const item of raw) {
    if (!isNotificationMetadataValue(item)) continue;
    unique.set(`${typeof item}:${String(item)}`, item);
  }
  return Array.from(unique.values()).sort(compareValues);
}

function normalizePath(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const segments: string[] = [];
  for (const segment of raw) {
    if (typeof segment !== "string") continue;
    const trimmed = segment.trim();
    if (trimmed.length > 0) {
      segments.push(trimmed);
    }
  }
  return segments.length > 0 ? segments : undefined;
}

function normalizeMatchers(raw: unknown): NotificationMetadataMatcher[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const byTarget = new Map<string, NotificationMetadataMatcher>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const candidate = entry as { key?: unknown; path?: unknown; values?: unknown };
    if (typeof candidate.key !== "string") continue;
    const key = candidate.key.trim();
    if (!key) continue;
    const path = normalizePath(candidate.path);
    const values = normalizeMatcherValues(candidate.values);
    const targetId = JSON.stringify([key, path ?? []]);
    const existing = byTarget.get(targetId);
    if (existing) {
      existing.values = normalizeMatcherValues([...existing.values, ...values]);
    } else {
      byTarget.set(targetId, {
        key,
        ...(path ? { path } : {}),
        values,
      });
    }
  }
  return Array.from(byTarget.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, matcher]) => matcher);
}

export function cloneClientNotificationFilter(
  filter: ClientNotificationFilter,
): ClientNotificationFilter {
  return {
    mode: filter.mode,
    matchers: filter.matchers.map((matcher) => ({
      key: matcher.key,
      ...(matcher.path ? { path: [...matcher.path] } : {}),
      values: [...matcher.values],
    })),
    includeMissing: filter.includeMissing,
  };
}

export function normalizeClientNotificationFilter(raw?: unknown): ClientNotificationFilter {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneClientNotificationFilter(DEFAULT_CLIENT_NOTIFICATION_FILTER);
  }
  const candidate = raw as {
    mode?: unknown;
    matchers?: unknown;
    includeMissing?: unknown;
  };
  return {
    mode: candidate.mode === "selected" ? "selected" : "all",
    matchers: normalizeMatchers(candidate.matchers),
    includeMissing:
      typeof candidate.includeMissing === "boolean"
        ? candidate.includeMissing
        : DEFAULT_CLIENT_NOTIFICATION_FILTER.includeMissing,
  };
}

export function isDefaultClientNotificationFilter(filter: ClientNotificationFilter): boolean {
  return filter.mode === "all" && filter.matchers.length === 0 && !filter.includeMissing;
}

function readMetadataPath(
  metadata: unknown,
  key: string,
  path: readonly string[] | undefined,
): NotificationMetadataValue | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return null;
  }
  let current: unknown = (metadata as Record<string, unknown>)[key];
  if (path) {
    for (const segment of path) {
      if (!current || typeof current !== "object" || Array.isArray(current)) {
        return null;
      }
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return isNotificationMetadataValue(current) ? current : null;
}

export interface NotificationEntityFilterContext {
  hasEntityScope: boolean;
  workspaceMetadata?: unknown;
  agentMetadata?: unknown;
}

export function matchesClientNotificationFilter(
  filter: ClientNotificationFilter,
  context: NotificationEntityFilterContext,
): boolean {
  if (filter.mode === "all" || !context.hasEntityScope) {
    return true;
  }
  let anyResolvedValue = false;
  for (const matcher of filter.matchers) {
    const workspaceValue = readMetadataPath(context.workspaceMetadata, matcher.key, matcher.path);
    const resolved =
      workspaceValue !== null
        ? workspaceValue
        : readMetadataPath(context.agentMetadata, matcher.key, matcher.path);
    if (resolved === null) {
      continue;
    }
    anyResolvedValue = true;
    if (matcher.values.some((candidate) => candidate === resolved)) {
      return true;
    }
  }
  return anyResolvedValue ? false : filter.includeMissing;
}

export function getNotificationPresenceGroupKey(filter: ClientNotificationFilter): string {
  if (filter.mode === "all") {
    return "default";
  }
  const normalized = normalizeClientNotificationFilter(filter);
  return `selected:${JSON.stringify({
    matchers: normalized.matchers,
    includeMissing: normalized.includeMissing,
  })}`;
}
