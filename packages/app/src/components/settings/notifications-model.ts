import {
  matchesNotificationWorkspaceTarget,
  normalizeNotificationPreferences,
  type NotificationPreferences,
  type NotificationWorkspaceFilterMode,
  type NotificationWorkspaceTarget,
} from "@getpaseo/protocol/notification-preferences";
import type { WorkspaceTitleSource } from "@/hooks/use-settings";
import type { HostFeatureSessionState } from "@/runtime/host-features";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { normalizeHostLabel } from "@/types/host-connection";
import { projectDisplayNameFromProjectId } from "@/utils/project-display-name";

export type NotificationEventKey = keyof NotificationPreferences["events"];

export interface NotificationPluginEntry {
  id: string;
  label: string;
}

export function collectNotificationPlugins(input: {
  configuredPlugins?: readonly { id: string; name?: string }[];
  installedPlugins: readonly { id: string; name?: string }[];
  mutedPluginIds: readonly string[];
}): NotificationPluginEntry[] {
  const byId = new Map<string, string>();

  const recordPlugin = (id: string, name?: string) => {
    const trimmedId = id.trim();
    if (trimmedId.length === 0) {
      return;
    }
    const trimmedName = typeof name === "string" ? name.trim() : "";
    const existing = byId.get(trimmedId);
    if (!existing || existing === trimmedId) {
      byId.set(trimmedId, trimmedName.length > 0 ? trimmedName : trimmedId);
    }
  };

  for (const plugin of input.configuredPlugins ?? []) {
    recordPlugin(plugin.id, plugin.name);
  }
  for (const plugin of input.installedPlugins) {
    recordPlugin(plugin.id, plugin.name);
  }
  for (const mutedId of input.mutedPluginIds) {
    recordPlugin(mutedId);
  }

  return Array.from(byId.entries())
    .sort(([leftId], [rightId]) => leftId.localeCompare(rightId))
    .map(([id, label]) => ({ id, label }));
}

export function collectNotificationPluginIds(
  installedPlugins: readonly { id: string }[],
  mutedPluginIds: readonly string[],
): string[] {
  return collectNotificationPlugins({ installedPlugins, mutedPluginIds }).map((entry) => entry.id);
}

export function setNotificationEventEnabled(
  preferences: NotificationPreferences,
  eventKey: NotificationEventKey,
  enabled: boolean,
): NotificationPreferences {
  return normalizeNotificationPreferences({
    ...preferences,
    events: {
      ...preferences.events,
      [eventKey]: enabled,
    },
  });
}

export function setNotificationPluginMuted(
  preferences: NotificationPreferences,
  pluginId: string,
  muted: boolean,
): NotificationPreferences {
  const currentMuted = new Set(preferences.plugins.muted);
  if (muted) {
    currentMuted.add(pluginId);
  } else {
    currentMuted.delete(pluginId);
  }
  return normalizeNotificationPreferences({
    ...preferences,
    plugins: {
      ...preferences.plugins,
      muted: Array.from(currentMuted),
    },
  });
}

export function hasConnectedHostMissingPushPreferences(
  hosts: readonly { serverId: string }[],
  sessions: HostFeatureSessionState["sessions"],
): boolean {
  for (const host of hosts) {
    const serverInfo = sessions[host.serverId]?.serverInfo;
    if (!serverInfo) {
      continue;
    }
    // COMPAT(pushNotificationPreferences): added in v0.18.0, remove gate after 2027-06-01.
    if (serverInfo.features?.pushNotificationPreferences !== true) {
      return true;
    }
  }
  return false;
}

export function hasConnectedHostMissingWorkspacePushFilters(
  hosts: readonly { serverId: string }[],
  sessions: HostFeatureSessionState["sessions"],
): boolean {
  for (const host of hosts) {
    const serverInfo = sessions[host.serverId]?.serverInfo;
    if (!serverInfo) {
      continue;
    }
    // COMPAT(pushNotificationWorkspaceFilters): added in v0.20.0, remove after 2027-06-03.
    if (serverInfo.features?.pushNotificationWorkspaceFilters !== true) {
      return true;
    }
  }
  return false;
}

export function setNotificationWorkspaceMode(
  preferences: NotificationPreferences,
  mode: NotificationWorkspaceFilterMode,
): NotificationPreferences {
  const normalized = normalizeNotificationPreferences(preferences);
  return normalizeNotificationPreferences({
    ...normalized,
    workspaces: {
      ...normalized.workspaces,
      mode,
    },
  });
}

function updateNotificationWorkspaceTargetList(
  list: readonly NotificationWorkspaceTarget[],
  target: NotificationWorkspaceTarget,
  include: boolean,
): NotificationWorkspaceTarget[] {
  const filtered = list.filter(
    (entry) => !(entry.serverId === target.serverId && entry.workspaceId === target.workspaceId),
  );
  if (include) {
    filtered.push({ serverId: target.serverId, workspaceId: target.workspaceId });
  }
  return filtered;
}

export function toggleNotificationWorkspaceAllowed(
  preferences: NotificationPreferences,
  target: NotificationWorkspaceTarget,
  allowed?: boolean,
): NotificationPreferences {
  const normalized = normalizeNotificationPreferences(preferences);
  const currentlyAllowed = matchesNotificationWorkspaceTarget(
    normalized.workspaces.allowed,
    target,
  );
  const nextAllowed = allowed ?? !currentlyAllowed;
  return normalizeNotificationPreferences({
    ...normalized,
    workspaces: {
      ...normalized.workspaces,
      allowed: updateNotificationWorkspaceTargetList(
        normalized.workspaces.allowed,
        target,
        nextAllowed,
      ),
    },
  });
}

export function toggleNotificationWorkspaceMuted(
  preferences: NotificationPreferences,
  target: NotificationWorkspaceTarget,
  muted?: boolean,
): NotificationPreferences {
  const normalized = normalizeNotificationPreferences(preferences);
  const currentlyMuted = matchesNotificationWorkspaceTarget(normalized.workspaces.muted, target);
  const nextMuted = muted ?? !currentlyMuted;
  return normalizeNotificationPreferences({
    ...normalized,
    workspaces: {
      ...normalized.workspaces,
      muted: updateNotificationWorkspaceTargetList(
        normalized.workspaces.muted,
        target,
        nextMuted,
      ),
    },
  });
}

export function setNotificationOnlyWorkspace(
  preferences: NotificationPreferences,
  target: NotificationWorkspaceTarget,
): NotificationPreferences {
  const normalized = normalizeNotificationPreferences(preferences);
  return normalizeNotificationPreferences({
    ...normalized,
    workspaces: {
      ...normalized.workspaces,
      mode: "only",
      allowed: [{ serverId: target.serverId, workspaceId: target.workspaceId }],
    },
  });
}

export function setNotificationMutedWorkspaceFromAll(
  preferences: NotificationPreferences,
  target: NotificationWorkspaceTarget,
): NotificationPreferences {
  const normalized = normalizeNotificationPreferences(preferences);
  return normalizeNotificationPreferences({
    ...normalized,
    workspaces: {
      ...normalized.workspaces,
      mode: "except",
      muted: [{ serverId: target.serverId, workspaceId: target.workspaceId }],
    },
  });
}

export function isNotificationSoleAllowedWorkspace(
  preferences: NotificationPreferences,
  target: NotificationWorkspaceTarget,
): boolean {
  const normalized = normalizeNotificationPreferences(preferences);
  return (
    normalized.workspaces.mode === "only" &&
    normalized.workspaces.allowed.length === 1 &&
    matchesNotificationWorkspaceTarget(normalized.workspaces.allowed, target)
  );
}

export interface NotificationWorkspaceRow {
  serverId: string;
  workspaceId: string;
  label: string;
  description: string | null;
  available: boolean;
}

export type NotificationWorkspaceDescriptorInput = Pick<
  WorkspaceDescriptor,
  "id" | "projectId" | "projectDisplayName" | "projectCustomName" | "name" | "archivingAt" | "background"
> & {
  gitRuntime?: Pick<NonNullable<WorkspaceDescriptor["gitRuntime"]>, "currentBranch"> | undefined;
};

export interface NotificationWorkspaceSessionInput {
  serverInfo?: { hostname?: string | null } | null;
  workspaces: Map<string, NotificationWorkspaceDescriptorInput>;
}

function normalizeCurrentBranch(currentBranch: string | null | undefined): string | null {
  if (!currentBranch) {
    return null;
  }
  const trimmed = currentBranch.trim();
  return trimmed.length === 0 || trimmed === "HEAD" ? null : trimmed;
}

function resolveWorkspaceRowTitle(
  workspace: NotificationWorkspaceDescriptorInput,
  workspaceTitleSource: WorkspaceTitleSource,
): string {
  if (workspaceTitleSource === "branch") {
    return normalizeCurrentBranch(workspace.gitRuntime?.currentBranch) ?? workspace.name;
  }
  return workspace.name;
}

function resolveProjectName(workspace: NotificationWorkspaceDescriptorInput): string {
  return (
    workspace.projectCustomName?.trim() ||
    workspace.projectDisplayName?.trim() ||
    projectDisplayNameFromProjectId(workspace.projectId)
  );
}

export function collectNotificationWorkspaces(input: {
  hosts: readonly { serverId: string; label?: string | null }[];
  sessions: Record<string, NotificationWorkspaceSessionInput | undefined>;
  savedTargets: readonly NotificationWorkspaceTarget[];
  workspaceTitleSource?: WorkspaceTitleSource;
}): NotificationWorkspaceRow[] {
  const workspaceTitleSource = input.workspaceTitleSource ?? "title";
  const hostByServerId = new Map<string, { serverId: string; label?: string | null }>();
  for (const host of input.hosts) {
    hostByServerId.set(host.serverId, host);
  }

  const distinctServerIds = new Set<string>();
  for (const host of input.hosts) {
    distinctServerIds.add(host.serverId);
  }
  for (const serverId of Object.keys(input.sessions)) {
    if (input.sessions[serverId]) {
      distinctServerIds.add(serverId);
    }
  }
  for (const target of input.savedTargets) {
    if (target.serverId.trim().length > 0) {
      distinctServerIds.add(target.serverId.trim());
    }
  }
  const showHostLabel = distinctServerIds.size > 1;

  const resolveHostDisplayLabel = (serverId: string): string => {
    const host = hostByServerId.get(serverId);
    const session = input.sessions[serverId];
    return normalizeHostLabel(host?.label ?? session?.serverInfo?.hostname, serverId);
  };

  const seenKeys = new Set<string>();
  const availableRows: NotificationWorkspaceRow[] = [];

  for (const serverId of distinctServerIds) {
    const session = input.sessions[serverId];
    if (!session) {
      continue;
    }
    const hostLabel = resolveHostDisplayLabel(serverId);
    for (const workspace of session.workspaces.values()) {
      if (workspace.archivingAt || workspace.background) {
        continue;
      }
      const key = `${serverId}\0${workspace.id}`;
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);

      const label = resolveWorkspaceRowTitle(workspace, workspaceTitleSource);
      const projectName = resolveProjectName(workspace);
      const description = showHostLabel
        ? projectName
          ? `${projectName} · ${hostLabel}`
          : hostLabel
        : projectName || null;

      availableRows.push({
        serverId,
        workspaceId: workspace.id,
        label,
        description,
        available: true,
      });
    }
  }

  availableRows.sort((left, right) => {
    const labelCompare = left.label.localeCompare(right.label);
    if (labelCompare !== 0) {
      return labelCompare;
    }
    const descriptionCompare = (left.description ?? "").localeCompare(right.description ?? "");
    if (descriptionCompare !== 0) {
      return descriptionCompare;
    }
    const serverCompare = left.serverId.localeCompare(right.serverId);
    if (serverCompare !== 0) {
      return serverCompare;
    }
    return left.workspaceId.localeCompare(right.workspaceId);
  });

  const unavailableRows: NotificationWorkspaceRow[] = [];
  for (const target of input.savedTargets) {
    const serverId = target.serverId.trim();
    const workspaceId = target.workspaceId.trim();
    if (!serverId || !workspaceId) {
      continue;
    }
    const key = `${serverId}\0${workspaceId}`;
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);

    const hostLabel = resolveHostDisplayLabel(serverId);
    unavailableRows.push({
      serverId,
      workspaceId,
      label: `${hostLabel} · ${workspaceId}`,
      description: null,
      available: false,
    });
  }

  unavailableRows.sort((left, right) => {
    const labelCompare = left.label.localeCompare(right.label);
    if (labelCompare !== 0) {
      return labelCompare;
    }
    const serverCompare = left.serverId.localeCompare(right.serverId);
    if (serverCompare !== 0) {
      return serverCompare;
    }
    return left.workspaceId.localeCompare(right.workspaceId);
  });

  return [...availableRows, ...unavailableRows];
}
