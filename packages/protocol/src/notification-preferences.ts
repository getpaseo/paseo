import { z } from "zod";

export type NotificationWorkspaceFilterMode = "all" | "only" | "except";

export interface NotificationWorkspaceTarget {
  serverId: string;
  workspaceId: string;
}

export interface NotificationWorkspacesPreferences {
  mode: NotificationWorkspaceFilterMode;
  allowed: NotificationWorkspaceTarget[];
  muted: NotificationWorkspaceTarget[];
}

export interface NotificationPreferences {
  enabled: boolean;
  events: {
    agentPermission: boolean;
    agentError: boolean;
    agentFinished: boolean;
    terminalNeedsInput: boolean;
    terminalFinished: boolean;
  };
  plugins: {
    enabled: boolean;
    muted: string[];
  };
  workspaces: NotificationWorkspacesPreferences;
}

export const NotificationEventsPreferencesSchema = z.object({
  agentPermission: z.boolean().optional(),
  agentError: z.boolean().optional(),
  agentFinished: z.boolean().optional(),
  terminalNeedsInput: z.boolean().optional(),
  terminalFinished: z.boolean().optional(),
});

export const NotificationPluginsPreferencesSchema = z.object({
  enabled: z.boolean().optional(),
  muted: z.array(z.string()).optional(),
});

export const NotificationWorkspaceTargetSchema = z.object({
  serverId: z.string(),
  workspaceId: z.string(),
});

export const NotificationWorkspacesPreferencesSchema = z.object({
  mode: z.string().optional(),
  allowed: z.array(NotificationWorkspaceTargetSchema).optional(),
  muted: z.array(NotificationWorkspaceTargetSchema).optional(),
});

export const NotificationPreferencesSchema = z.object({
  enabled: z.boolean().optional(),
  events: NotificationEventsPreferencesSchema.optional(),
  plugins: NotificationPluginsPreferencesSchema.optional(),
  workspaces: NotificationWorkspacesPreferencesSchema.optional(),
});

export type NotificationPreferencesInput = z.infer<typeof NotificationPreferencesSchema>;

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  enabled: true,
  events: {
    agentPermission: true,
    agentError: true,
    agentFinished: false,
    terminalNeedsInput: true,
    terminalFinished: false,
  },
  plugins: {
    enabled: true,
    muted: [],
  },
  workspaces: {
    mode: "all",
    allowed: [],
    muted: [],
  },
};

export type NotificationKind =
  | {
      kind: "agent";
      reason: "permission" | "error" | "finished";
      serverId?: string;
      workspaceId?: string;
    }
  | {
      kind: "terminal";
      reason: "needs_input" | "finished";
      serverId?: string;
      workspaceId?: string;
    }
  | {
      kind: "plugin";
      pluginId: string;
      serverId?: string;
      workspaceId?: string;
    };

function normalizeWorkspaceTargets(raw: unknown): NotificationWorkspaceTarget[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const byKey = new Map<string, NotificationWorkspaceTarget>();
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const candidate = item as { serverId?: unknown; workspaceId?: unknown };
    if (typeof candidate.serverId !== "string" || typeof candidate.workspaceId !== "string") {
      continue;
    }
    const serverId = candidate.serverId.trim();
    const workspaceId = candidate.workspaceId.trim();
    if (!serverId || !workspaceId) {
      continue;
    }
    const key = `${serverId}\0${workspaceId}`;
    if (!byKey.has(key)) {
      byKey.set(key, { serverId, workspaceId });
    }
  }
  return Array.from(byKey.values()).sort((a, b) => {
    if (a.serverId !== b.serverId) {
      return a.serverId < b.serverId ? -1 : 1;
    }
    if (a.workspaceId !== b.workspaceId) {
      return a.workspaceId < b.workspaceId ? -1 : 1;
    }
    return 0;
  });
}

function normalizeWorkspaceFilterMode(raw: unknown): NotificationWorkspaceFilterMode {
  return raw === "only" || raw === "except" ? raw : "all";
}

export function normalizeNotificationPreferences(raw?: unknown): NotificationPreferences {
  if (!raw || typeof raw !== "object") {
    return {
      enabled: DEFAULT_NOTIFICATION_PREFERENCES.enabled,
      events: { ...DEFAULT_NOTIFICATION_PREFERENCES.events },
      plugins: {
        enabled: DEFAULT_NOTIFICATION_PREFERENCES.plugins.enabled,
        muted: [...DEFAULT_NOTIFICATION_PREFERENCES.plugins.muted],
      },
      workspaces: {
        mode: DEFAULT_NOTIFICATION_PREFERENCES.workspaces.mode,
        allowed: [],
        muted: [],
      },
    };
  }

  const candidate = raw as {
    enabled?: unknown;
    events?: unknown;
    plugins?: unknown;
    workspaces?: unknown;
  };
  const eventsCandidate =
    candidate.events && typeof candidate.events === "object"
      ? (candidate.events as Record<string, unknown>)
      : {};
  const pluginsCandidate =
    candidate.plugins && typeof candidate.plugins === "object"
      ? (candidate.plugins as { enabled?: unknown; muted?: unknown })
      : {};
  const workspacesCandidate =
    candidate.workspaces && typeof candidate.workspaces === "object"
      ? (candidate.workspaces as { mode?: unknown; allowed?: unknown; muted?: unknown })
      : {};

  const muted = Array.isArray(pluginsCandidate.muted)
    ? Array.from(
        new Set(
          pluginsCandidate.muted
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter((item) => item.length > 0),
        ),
      ).sort()
    : [...DEFAULT_NOTIFICATION_PREFERENCES.plugins.muted];

  return {
    enabled:
      typeof candidate.enabled === "boolean"
        ? candidate.enabled
        : DEFAULT_NOTIFICATION_PREFERENCES.enabled,
    events: {
      agentPermission:
        typeof eventsCandidate.agentPermission === "boolean"
          ? eventsCandidate.agentPermission
          : DEFAULT_NOTIFICATION_PREFERENCES.events.agentPermission,
      agentError:
        typeof eventsCandidate.agentError === "boolean"
          ? eventsCandidate.agentError
          : DEFAULT_NOTIFICATION_PREFERENCES.events.agentError,
      agentFinished:
        typeof eventsCandidate.agentFinished === "boolean"
          ? eventsCandidate.agentFinished
          : DEFAULT_NOTIFICATION_PREFERENCES.events.agentFinished,
      terminalNeedsInput:
        typeof eventsCandidate.terminalNeedsInput === "boolean"
          ? eventsCandidate.terminalNeedsInput
          : DEFAULT_NOTIFICATION_PREFERENCES.events.terminalNeedsInput,
      terminalFinished:
        typeof eventsCandidate.terminalFinished === "boolean"
          ? eventsCandidate.terminalFinished
          : DEFAULT_NOTIFICATION_PREFERENCES.events.terminalFinished,
    },
    plugins: {
      enabled:
        typeof pluginsCandidate.enabled === "boolean"
          ? pluginsCandidate.enabled
          : DEFAULT_NOTIFICATION_PREFERENCES.plugins.enabled,
      muted,
    },
    workspaces: {
      mode: normalizeWorkspaceFilterMode(workspacesCandidate.mode),
      allowed: normalizeWorkspaceTargets(workspacesCandidate.allowed),
      muted: normalizeWorkspaceTargets(workspacesCandidate.muted),
    },
  };
}

export function matchesNotificationWorkspaceTarget(
  list: readonly NotificationWorkspaceTarget[],
  target: { serverId?: string; workspaceId?: string },
): boolean {
  const serverId = target.serverId?.trim();
  const workspaceId = target.workspaceId?.trim();
  if (!serverId || !workspaceId) {
    return false;
  }
  return list.some((entry) => entry.serverId === serverId && entry.workspaceId === workspaceId);
}

export function isWorkspaceNotificationAllowed(
  prefs: NotificationPreferences,
  target: { serverId?: string; workspaceId?: string },
): boolean {
  switch (prefs.workspaces.mode) {
    case "all":
      return true;
    case "only":
      return matchesNotificationWorkspaceTarget(prefs.workspaces.allowed, target);
    case "except":
      return !matchesNotificationWorkspaceTarget(prefs.workspaces.muted, target);
  }
}

export function shouldDeliverNotification(
  prefs: NotificationPreferences,
  target: NotificationKind,
): boolean {
  if (!prefs.enabled) {
    return false;
  }

  let kindAllowed = false;
  switch (target.kind) {
    case "agent":
      switch (target.reason) {
        case "permission":
          kindAllowed = prefs.events.agentPermission;
          break;
        case "error":
          kindAllowed = prefs.events.agentError;
          break;
        case "finished":
          kindAllowed = prefs.events.agentFinished;
          break;
      }
      break;
    case "terminal":
      switch (target.reason) {
        case "needs_input":
          kindAllowed = prefs.events.terminalNeedsInput;
          break;
        case "finished":
          kindAllowed = prefs.events.terminalFinished;
          break;
      }
      break;
    case "plugin":
      kindAllowed = prefs.plugins.enabled && !prefs.plugins.muted.includes(target.pluginId);
      break;
  }

  if (!kindAllowed) {
    return false;
  }

  return isWorkspaceNotificationAllowed(prefs, target);
}
