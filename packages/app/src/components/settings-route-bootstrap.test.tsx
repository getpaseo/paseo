import React, { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveStartupNavigationReady,
  type StartupBlocker,
  type StartupRegistryStatus,
} from "@/navigation/host-runtime-bootstrap";

const { state } = vi.hoisted(() => ({
  state: {
    startupBlocker: { kind: "none" } as StartupBlocker,
    hostRegistryStatus: "ready" as StartupRegistryStatus,
    isCompactLayout: false,
    sectionParam: "shortcuts",
    hosts: [] as { serverId: string }[],
  },
}));

vi.mock("expo-router", () => ({
  Redirect: ({ href }: { href: unknown }) =>
    React.createElement("div", { "data-testid": "redirect", "data-href": String(href) }),
  useLocalSearchParams: () => ({ section: state.sectionParam }),
}));

vi.mock("@/constants/layout", () => ({
  useIsCompactFormFactor: () => state.isCompactLayout,
}));

vi.mock("@/app/_layout", () => ({
  useHostRuntimeBootstrapState: () => ({
    splashError:
      state.startupBlocker.kind === "managed-daemon-error" ? state.startupBlocker.message : null,
    retry: () => undefined,
    isWaitingForHost: false,
    isWaitingForSetup: false,
    storeReady: resolveStartupNavigationReady({ startupBlocker: state.startupBlocker }),
    startupBlocker: state.startupBlocker,
  }),
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHostRegistryStatus: () => state.hostRegistryStatus,
  useHosts: () => state.hosts,
  useHostRuntimeSnapshot: () => null,
}));

vi.mock("@/hooks/use-is-local-daemon", () => ({
  useLocalDaemonServerIdState: () => ({ status: "resolved", serverId: null }),
  useLocalDaemonServerId: () => null,
}));

vi.mock("@/stores/navigation-active-workspace-store", () => ({
  useLastWorkspaceServerId: () => null,
}));

vi.mock("@/screens/startup-splash-screen", () => ({
  StartupSplashScreen: () => React.createElement("div", { "data-testid": "startup-splash" }),
}));

vi.mock("@/screens/lazy-settings-screen", () => ({
  LazySettingsScreen: ({ view }: { view: unknown }) =>
    React.createElement("div", {
      "data-testid": "lazy-settings-screen",
      "data-view": JSON.stringify(view),
    }),
}));

import SettingsIndexRoute from "@/app/settings/index";
import SettingsSectionRoute from "@/app/settings/[section]";
import SettingsHostsSectionRoute from "@/app/settings/hosts/index";

function renderRoute(element: ReactNode): string {
  return renderToStaticMarkup(element);
}

beforeEach(() => {
  state.startupBlocker = { kind: "none" };
  state.hostRegistryStatus = "ready";
  state.isCompactLayout = false;
  state.sectionParam = "shortcuts";
  state.hosts = [];
});

describe("Settings route bootstrap boundary", () => {
  it("holds the startup splash on /settings/[section] while the desktop daemon is starting or registry is loading", () => {
    state.startupBlocker = { kind: "managed-daemon-starting" };
    expect(renderRoute(React.createElement(SettingsSectionRoute))).toContain(
      'data-testid="startup-splash"',
    );
    expect(renderRoute(React.createElement(SettingsSectionRoute))).not.toContain(
      'data-testid="lazy-settings-screen"',
    );

    state.startupBlocker = { kind: "none" };
    state.hostRegistryStatus = "loading";
    expect(renderRoute(React.createElement(SettingsSectionRoute))).toContain(
      'data-testid="startup-splash"',
    );

    state.hostRegistryStatus = "ready";
    const readyHtml = renderRoute(React.createElement(SettingsSectionRoute));
    expect(readyHtml).toContain('data-testid="lazy-settings-screen"');
    expect(readyHtml).toContain("shortcuts");
  });

  it("keeps client Settings routes accessible when managed daemon startup fails and the registry is ready", () => {
    state.startupBlocker = { kind: "managed-daemon-error", message: "daemon failed" };
    state.hostRegistryStatus = "ready";

    const sectionHtml = renderRoute(React.createElement(SettingsSectionRoute));
    expect(sectionHtml).toContain('data-testid="lazy-settings-screen"');
    expect(sectionHtml).toContain("shortcuts");

    const hostsHtml = renderRoute(React.createElement(SettingsHostsSectionRoute));
    expect(hostsHtml).toContain('data-href="/settings"');

    const indexHtml = renderRoute(React.createElement(SettingsIndexRoute));
    expect(indexHtml).toContain('data-testid="redirect"');
    expect(indexHtml).toContain("/settings/general");

    // Legacy /settings/daemon compat redirect stays gated on daemon startup errors.
    state.sectionParam = "daemon";
    expect(renderRoute(React.createElement(SettingsSectionRoute))).toContain(
      'data-testid="startup-splash"',
    );
  });

  it("holds the startup splash on /settings before redirecting or rendering compact root", () => {
    state.startupBlocker = { kind: "managed-daemon-starting" };
    const wideBooting = renderRoute(React.createElement(SettingsIndexRoute));
    expect(wideBooting).toContain('data-testid="startup-splash"');
    expect(wideBooting).not.toContain('data-testid="redirect"');

    state.startupBlocker = { kind: "none" };
    const wideReady = renderRoute(React.createElement(SettingsIndexRoute));
    expect(wideReady).toContain('data-testid="redirect"');
    expect(wideReady).toContain("/settings/general");

    state.isCompactLayout = true;
    state.hostRegistryStatus = "loading";
    expect(renderRoute(React.createElement(SettingsIndexRoute))).toContain(
      'data-testid="startup-splash"',
    );

    state.hostRegistryStatus = "ready";
    expect(renderRoute(React.createElement(SettingsIndexRoute))).toContain(
      'data-testid="lazy-settings-screen"',
    );
  });

  it("holds the startup splash on /settings/hosts while startup is pending", () => {
    state.startupBlocker = { kind: "managed-daemon-starting" };
    expect(renderRoute(React.createElement(SettingsHostsSectionRoute))).toContain(
      'data-testid="startup-splash"',
    );

    state.startupBlocker = { kind: "none" };
    expect(renderRoute(React.createElement(SettingsHostsSectionRoute))).toContain(
      'data-href="/settings"',
    );
  });

  it("sends /settings/hosts to a saved host's Connection page", () => {
    state.hosts = [{ serverId: "host-a" }];
    expect(renderRoute(React.createElement(SettingsHostsSectionRoute))).toContain(
      'data-href="/settings/hosts/host-a/connection"',
    );
  });
});
