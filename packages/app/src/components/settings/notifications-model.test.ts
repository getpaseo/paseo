import { DEFAULT_NOTIFICATION_PREFERENCES } from "@getpaseo/protocol/notification-preferences";
import { describe, expect, it } from "vitest";
import {
  collectNotificationPluginIds,
  collectNotificationPlugins,
  hasConnectedHostMissingPushHidePreviews,
  hasConnectedHostMissingPushPreferences,
  setNotificationEventEnabled,
  setNotificationHidePreviews,
  setNotificationPluginMuted,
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

  it("updates hidePreviews without mutating other preferences", () => {
    const next = setNotificationHidePreviews(DEFAULT_NOTIFICATION_PREFERENCES, true);
    expect(next.hidePreviews).toBe(true);
    expect(next.enabled).toBe(true);
    expect(DEFAULT_NOTIFICATION_PREFERENCES.hidePreviews).toBe(false);

    const restored = setNotificationHidePreviews(next, false);
    expect(restored.hidePreviews).toBe(false);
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

  it.each([
    {
      name: "supports preview hiding",
      features: { pushNotificationHidePreviews: true },
      missing: false,
    },
    {
      name: "supports preferences but not preview hiding",
      features: { pushNotificationPreferences: true },
      missing: true,
    },
    { name: "advertises no push features", features: undefined, missing: true },
  ])("reports a host that $name as missing=$missing", ({ features, missing }) => {
    const sessions = {
      "srv-a": {
        serverInfo: {
          serverId: "srv-a",
          hostname: "host-a",
          version: "0.22.0",
          machineKind: null,
          capabilities: undefined,
          features,
        },
      },
    };

    expect(hasConnectedHostMissingPushHidePreviews([{ serverId: "srv-a" }], sessions)).toBe(
      missing,
    );
  });

  it("ignores hosts that have not reported serverInfo yet", () => {
    expect(hasConnectedHostMissingPushHidePreviews([{ serverId: "srv-a" }], {})).toBe(false);
  });
});
