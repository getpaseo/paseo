import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";
import { describe, expect, it } from "vitest";
import {
  collectNotificationPluginIds,
  collectNotificationPlugins,
  collectNotificationWorkspaces,
  hasConnectedHostMissingPushPreferences,
  hasConnectedHostMissingWorkspacePushFilters,
  isNotificationSoleAllowedWorkspace,
  setNotificationEventEnabled,
  setNotificationMutedWorkspaceFromAll,
  setNotificationOnlyWorkspace,
  setNotificationPluginMuted,
  setNotificationWorkspaceMode,
  toggleNotificationWorkspaceAllowed,
  toggleNotificationWorkspaceMuted,
} from "./notifications-model";

describe("notifications settings model", () => {
  it("unions installed plugin IDs and muted plugin IDs in sorted unique order", () => {
    const installed = [{ id: "zeta-plugin" }, { id: "alpha-plugin" }, { id: "zeta-plugin" }];
    const muted = ["beta-removed-plugin", "alpha-plugin"];

    expect(collectNotificationPluginIds(installed, muted)).toEqual([
      "alpha-plugin",
      "beta-removed-plugin",
      "zeta-plugin",
    ]);
  });

  it("merges server-only configured plugins and display names with client-bundle and muted plugin IDs", () => {
    const configuredPlugins = [
      { id: "server-pipeline", name: "Server Pipeline" },
      { id: "shared-plugin", name: "Shared Plugin" },
      { id: "headless-id-only" },
    ];
    const installedPlugins = [{ id: "shared-plugin" }, { id: "client-only-plugin" }];
    const mutedPluginIds = ["removed-muted-plugin", "server-pipeline"];

    expect(
      collectNotificationPlugins({
        configuredPlugins,
        installedPlugins,
        mutedPluginIds,
      }),
    ).toEqual([
      { id: "client-only-plugin", label: "client-only-plugin" },
      { id: "headless-id-only", label: "headless-id-only" },
      { id: "removed-muted-plugin", label: "removed-muted-plugin" },
      { id: "server-pipeline", label: "Server Pipeline" },
      { id: "shared-plugin", label: "Shared Plugin" },
    ]);
  });

  it("mutes and unmutes individual plugins while keeping muted IDs normalized", () => {
    const mutedOnce = setNotificationPluginMuted(
      DEFAULT_NOTIFICATION_PREFERENCES,
      "ci-plugin",
      true,
    );
    expect(mutedOnce.plugins.muted).toEqual(["ci-plugin"]);

    const mutedTwice = setNotificationPluginMuted(mutedOnce, "alerts-plugin", true);
    expect(mutedTwice.plugins.muted).toEqual(["alerts-plugin", "ci-plugin"]);

    const unmuted = setNotificationPluginMuted(mutedTwice, "ci-plugin", false);
    expect(unmuted.plugins.muted).toEqual(["alerts-plugin"]);
  });

  it("updates individual built-in event switches without mutating other preferences", () => {
    const next = setNotificationEventEnabled(
      DEFAULT_NOTIFICATION_PREFERENCES,
      "agentFinished",
      true,
    );
    expect(next.events.agentFinished).toBe(true);
    expect(next.events.agentPermission).toBe(true);
    expect(next.events.agentError).toBe(true);
    expect(DEFAULT_NOTIFICATION_PREFERENCES.events.agentFinished).toBe(false);
  });

  it("detects when any connected host with serverInfo lacks pushNotificationPreferences", () => {
    const hosts = [{ serverId: "srv-new" }, { serverId: "srv-old" }];

    expect(
      hasConnectedHostMissingPushPreferences(hosts, {
        "srv-new": {
          serverInfo: {
            serverId: "srv-new",
            hostname: "new-host",
            version: "0.18.0",
            machineKind: null,
            capabilities: undefined,
            features: { pushNotificationPreferences: true },
          },
        },
        "srv-old": {
          serverInfo: {
            serverId: "srv-old",
            hostname: "old-host",
            version: "0.17.0",
            machineKind: null,
            capabilities: undefined,
            features: {},
          },
        },
      }),
    ).toBe(true);

    expect(
      hasConnectedHostMissingPushPreferences([{ serverId: "srv-new" }], {
        "srv-new": {
          serverInfo: {
            serverId: "srv-new",
            hostname: "new-host",
            version: "0.18.0",
            machineKind: null,
            capabilities: undefined,
            features: { pushNotificationPreferences: true },
          },
        },
      }),
    ).toBe(false);
  });

  it("switches workspace filter mode non-destructively while preserving allowed and muted lists", () => {
    const initial: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      workspaces: {
        mode: "only",
        allowed: [{ serverId: "srv-1", workspaceId: "ws-orch" }],
        muted: [{ serverId: "srv-1", workspaceId: "ws-worker" }],
      },
    };

    const switchedToAll = setNotificationWorkspaceMode(initial, "all");
    expect(switchedToAll.workspaces).toEqual({
      mode: "all",
      allowed: [{ serverId: "srv-1", workspaceId: "ws-orch" }],
      muted: [{ serverId: "srv-1", workspaceId: "ws-worker" }],
    });

    const switchedToExcept = setNotificationWorkspaceMode(switchedToAll, "except");
    expect(switchedToExcept.workspaces).toEqual({
      mode: "except",
      allowed: [{ serverId: "srv-1", workspaceId: "ws-orch" }],
      muted: [{ serverId: "srv-1", workspaceId: "ws-worker" }],
    });
  });

  it("toggles workspace allowlist and mute membership without dropping unrelated targets or modes", () => {
    const allowedOne = toggleNotificationWorkspaceAllowed(DEFAULT_NOTIFICATION_PREFERENCES, {
      serverId: "srv-1",
      workspaceId: "ws-orch",
    });
    expect(allowedOne.workspaces.allowed).toEqual([{ serverId: "srv-1", workspaceId: "ws-orch" }]);

    const allowedTwo = toggleNotificationWorkspaceAllowed(
      allowedOne,
      { serverId: "srv-2", workspaceId: "ws-api" },
      true,
    );
    expect(allowedTwo.workspaces.allowed).toEqual([
      { serverId: "srv-1", workspaceId: "ws-orch" },
      { serverId: "srv-2", workspaceId: "ws-api" },
    ]);

    const removedOne = toggleNotificationWorkspaceAllowed(allowedTwo, {
      serverId: "srv-1",
      workspaceId: "ws-orch",
    });
    expect(removedOne.workspaces.allowed).toEqual([{ serverId: "srv-2", workspaceId: "ws-api" }]);

    const mutedOne = toggleNotificationWorkspaceMuted(removedOne, {
      serverId: "srv-1",
      workspaceId: "ws-worker",
    });
    expect(mutedOne.workspaces.muted).toEqual([{ serverId: "srv-1", workspaceId: "ws-worker" }]);
    expect(mutedOne.workspaces.allowed).toEqual([{ serverId: "srv-2", workspaceId: "ws-api" }]);

    const unmuted = toggleNotificationWorkspaceMuted(
      mutedOne,
      { serverId: "srv-1", workspaceId: "ws-worker" },
      false,
    );
    expect(unmuted.workspaces.muted).toEqual([]);
  });

  it("supports one-click only-workspace and mute-from-all transitions without reviving prior mutes", () => {
    const withOldMutes: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      workspaces: {
        mode: "all",
        allowed: [{ serverId: "srv-1", workspaceId: "ws-old-allow" }],
        muted: [{ serverId: "srv-1", workspaceId: "ws-stale-mute" }],
      },
    };

    const mutedFromAll = setNotificationMutedWorkspaceFromAll(withOldMutes, {
      serverId: "srv-1",
      workspaceId: "ws-worker",
    });
    expect(mutedFromAll.workspaces).toEqual({
      mode: "except",
      allowed: [{ serverId: "srv-1", workspaceId: "ws-old-allow" }],
      muted: [{ serverId: "srv-1", workspaceId: "ws-worker" }],
    });

    const onlyOrch = setNotificationOnlyWorkspace(mutedFromAll, {
      serverId: "srv-1",
      workspaceId: "ws-orch",
    });
    expect(onlyOrch.workspaces).toEqual({
      mode: "only",
      allowed: [{ serverId: "srv-1", workspaceId: "ws-orch" }],
      muted: [{ serverId: "srv-1", workspaceId: "ws-worker" }],
    });
    expect(
      isNotificationSoleAllowedWorkspace(onlyOrch, { serverId: "srv-1", workspaceId: "ws-orch" }),
    ).toBe(true);
    expect(
      isNotificationSoleAllowedWorkspace(
        toggleNotificationWorkspaceAllowed(onlyOrch, {
          serverId: "srv-1",
          workspaceId: "ws-extra",
        }),
        { serverId: "srv-1", workspaceId: "ws-orch" },
      ),
    ).toBe(false);
  });

  it("detects when any connected host with serverInfo lacks pushNotificationWorkspaceFilters", () => {
    const hosts = [{ serverId: "srv-new" }, { serverId: "srv-old" }];

    expect(
      hasConnectedHostMissingWorkspacePushFilters(hosts, {
        "srv-new": {
          serverInfo: {
            serverId: "srv-new",
            hostname: "new-host",
            version: "0.20.0",
            machineKind: null,
            capabilities: undefined,
            features: { pushNotificationWorkspaceFilters: true },
          },
        },
        "srv-old": {
          serverInfo: {
            serverId: "srv-old",
            hostname: "old-host",
            version: "0.19.0",
            machineKind: null,
            capabilities: undefined,
            features: { pushNotificationPreferences: true },
          },
        },
      }),
    ).toBe(true);

    expect(
      hasConnectedHostMissingWorkspacePushFilters([{ serverId: "srv-new" }], {
        "srv-new": {
          serverInfo: {
            serverId: "srv-new",
            hostname: "new-host",
            version: "0.20.0",
            machineKind: null,
            capabilities: undefined,
            features: { pushNotificationWorkspaceFilters: true },
          },
        },
      }),
    ).toBe(false);
  });

  it("collects live workspaces across hosts with branch title option and appends fallback rows for stale targets", () => {
    const hosts = [
      { serverId: "srv-1", label: "Mac Studio" },
      { serverId: "srv-2", label: "Linux Box" },
    ];
    const sessions = {
      "srv-1": {
        serverInfo: { hostname: "mac-studio" },
        workspaces: new Map([
          [
            "ws-orch",
            {
              id: "ws-orch",
              projectId: "proj-paseo",
              projectDisplayName: "paseo",
              projectCustomName: "Paseo",
              name: "Orchestrator",
              archivingAt: null,
              background: false,
              gitRuntime: { currentBranch: "main" },
            },
          ],
          [
            "ws-arch",
            {
              id: "ws-arch",
              projectId: "proj-paseo",
              projectDisplayName: "paseo",
              projectCustomName: null,
              name: "Archived",
              archivingAt: "2026-01-01T00:00:00.000Z",
              background: false,
              gitRuntime: { currentBranch: "old" },
            },
          ],
          [
            "ws-bg",
            {
              id: "ws-bg",
              projectId: "proj-paseo",
              projectDisplayName: "paseo",
              projectCustomName: null,
              name: "Background",
              archivingAt: null,
              background: true,
              gitRuntime: undefined,
            },
          ],
        ]),
      },
      "srv-2": {
        serverInfo: { hostname: "linux-box" },
        workspaces: new Map([
          [
            "ws-worker",
            {
              id: "ws-worker",
              projectId: "proj-api",
              projectDisplayName: "api",
              projectCustomName: null,
              name: "Worker",
              archivingAt: null,
              background: false,
              gitRuntime: { currentBranch: "feat/queue" },
            },
          ],
        ]),
      },
    };

    expect(
      collectNotificationWorkspaces({
        hosts,
        sessions,
        savedTargets: [
          { serverId: "srv-1", workspaceId: "ws-arch" },
          { serverId: "srv-offline", workspaceId: "ws-stale" },
          { serverId: "srv-1", workspaceId: "ws-orch" },
        ],
        workspaceTitleSource: "title",
      }),
    ).toEqual([
      {
        serverId: "srv-1",
        workspaceId: "ws-orch",
        label: "Orchestrator",
        description: "Paseo · Mac Studio",
        available: true,
      },
      {
        serverId: "srv-2",
        workspaceId: "ws-worker",
        label: "Worker",
        description: "api · Linux Box",
        available: true,
      },
      {
        serverId: "srv-1",
        workspaceId: "ws-arch",
        label: "Mac Studio · ws-arch",
        description: null,
        available: false,
      },
      {
        serverId: "srv-offline",
        workspaceId: "ws-stale",
        label: "srv-offline · ws-stale",
        description: null,
        available: false,
      },
    ]);

    expect(
      collectNotificationWorkspaces({
        hosts: [{ serverId: "srv-2", label: "Linux Box" }],
        sessions: { "srv-2": sessions["srv-2"] },
        savedTargets: [],
        workspaceTitleSource: "branch",
      }),
    ).toEqual([
      {
        serverId: "srv-2",
        workspaceId: "ws-worker",
        label: "feat/queue",
        description: "api",
        available: true,
      },
    ]);
  });
});
