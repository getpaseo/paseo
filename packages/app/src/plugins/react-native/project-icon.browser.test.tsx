import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ProjectRef } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "@/data/query-client";
import { projectIconCache } from "@/projects/icon-cache";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import { runPluginClientBundle, type PluginClientRuntime } from "../evaluate";
import { PluginInstallationProvider } from "../installation-provider";
import type { InstalledPlugin } from "../types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const HOST_ID = "project-icon-host";
const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function setHostRuntimeSnapshot(
  serverId: string,
  patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
) {
  const controllers = (
    getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    }
  ).controllers;
  const controller = controllers.get(serverId);
  if (!controller) throw new Error(`Missing controller for ${serverId}`);
  (
    controller as unknown as {
      updateSnapshot: (
        patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot(patch);
}

function makePlugin(serverId: string): InstalledPlugin {
  return {
    id: "project-icon-test",
    serverId,
    clientBundle: "",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: "project-icon-test",
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    queryClient: new QueryClient(),
    cleanup: () => undefined,
    settingsScreens: [],
    surfaces: [],
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [],
    actions: [],
    keybindings: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    assistantSelectionActions: [],
    attachmentSources: [],
    themes: [],
    chatFooterItems: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
  };
}

function makeProjectRef(hostId: string, id: string): ProjectRef {
  return {
    kind: "project",
    key: JSON.stringify([hostId, id]),
    hostId,
    id,
  };
}

afterEach(async () => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  queryClient.clear();
  projectIconCache.setHosts([]);
  await projectIconCache.flush();
  useSessionStore.getState().clearSession(HOST_ID);
});

describe("plugin <ProjectIcon />", () => {
  it("exposes ProjectIcon from @getpaseo/plugin/client/ui, renders fallback, and reuses Paseo icon cache", async () => {
    const evaluated = runPluginClientBundle(
      { serverId: HOST_ID, pluginId: "project-icon-test" },
      `(function(require) {
        const React = require("react");
        const { ProjectIcon } = require("@getpaseo/plugin/client/ui");
        return {
          default: function(client) {
            client.addScreen({
              id: "main",
              title: "Project Icon",
              Component: function IconScreen(props) {
                return React.createElement(ProjectIcon, props);
              },
            });
            return function() {};
          },
        };
      })`,
      {} as PluginClientRuntime,
    );
    const Screen = evaluated.surfaces[0]?.Component as unknown as React.ComponentType<
      Record<string, unknown>
    >;
    expect(Screen).toBeTypeOf("function");

    seedSessionHosts([HOST_ID]);
    const runtimeStore = getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController & { stop?: () => Promise<void> }>;
      directorySyncByServer: Map<string, { restoreCachedDirectory: () => Promise<void> }>;
    };
    await runtimeStore.controllers.get(HOST_ID)?.stop?.();
    await runtimeStore.directorySyncByServer.get(HOST_ID)?.restoreCachedDirectory();
    const fakeClient = new DaemonClient({
      url: "ws://127.0.0.1:1",
      clientId: "project-icon-daemon",
      reconnect: { enabled: false },
    });
    let iconFetches = 0;
    Object.assign(fakeClient, {
      observeEvents: () => ({
        ready: Promise.resolve({ subscriptionId: "events" }),
        subscribe: () => () => undefined,
        release: async () => undefined,
      }),
      getProjectIcon: async () => {
        iconFetches += 1;
        return {
          requestId: "icon-1",
          icon: { mimeType: "image/png", data: ONE_PIXEL_PNG_BASE64 },
        };
      },
    });
    useSessionStore.getState().initializeSession(HOST_ID, null);
    useSessionStore.getState().updateSessionServerInfo(HOST_ID, {
      serverId: HOST_ID,
      hostname: "local",
      version: "0.20.3",
      capabilities: {},
      features: { projectCustomIcon: true },
    });
    const store = getHostRuntimeStore();
    projectIconCache.setHosts([HOST_ID]);
    store.acceptProjectSnapshot(HOST_ID, {
      projectId: "proj-alpha",
      projectDisplayName: "org/Alpha",
      projectCustomName: null,
      projectRootPath: "/repos/alpha",
      projectKind: "git",
      projectIconRevision: "rev-1",
    });
    store.acceptProjectSnapshot(HOST_ID, {
      projectId: "proj-beta",
      projectDisplayName: "Beta",
      projectCustomName: null,
      projectRootPath: "/repos/beta",
      projectKind: "git",
      projectIconRevision: "rev-2",
    });
    setHostRuntimeSnapshot(HOST_ID, { client: fakeClient, connectionStatus: "online" });

    // Seed Paseo's shared queryClient for proj-beta so ProjectIcon reuses it without fetching.
    queryClient.setQueryData(["projectIcon", HOST_ID, "proj-beta", "rev-2"], {
      mimeType: "image/png",
      data: ONE_PIXEL_PNG_BASE64,
    });

    const plugin = makePlugin(HOST_ID);
    const alphaRef = makeProjectRef(HOST_ID, "proj-alpha");
    const betaRef = makeProjectRef(HOST_ID, "proj-beta");
    const missingRef = makeProjectRef(HOST_ID, "proj-missing");

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    // 1. Cached icon in Paseo queryClient renders immediately without RPC fetch.
    await act(async () => {
      root?.render(
        <PluginInstallationProvider plugin={plugin}>
          <Screen project={betaRef} size={24} testID="beta-icon" />
        </PluginInstallationProvider>,
      );
    });
    await expect
      .poll(() => container?.querySelector('[data-testid="beta-icon"] img'))
      .not.toBeNull();
    expect(iconFetches).toBe(0);

    // 2. Uncached project fetches once and renders image; missing project falls back to displayName initial (including surrogate pairs).
    await act(async () => {
      root?.render(
        <PluginInstallationProvider plugin={plugin}>
          <Screen project={alphaRef} testID="alpha-icon" />
          <Screen project={missingRef} size={28} displayName="Custom Repo" testID="missing-icon" />
          <Screen project={missingRef} size={20} displayName="🚀 Rocket" testID="emoji-icon" />
        </PluginInstallationProvider>,
      );
    });
    await expect
      .poll(() => container?.querySelector('[data-testid="alpha-icon"] img'))
      .not.toBeNull();
    expect(iconFetches).toBe(1);

    const missingBox = container.querySelector(
      '[data-testid="missing-icon"]',
    ) as HTMLElement | null;
    expect(missingBox).not.toBeNull();
    expect(missingBox?.textContent).toBe("C");
    expect(missingBox?.style.width).toBe("28px");
    expect(missingBox?.style.height).toBe("28px");

    const emojiBox = container.querySelector('[data-testid="emoji-icon"]') as HTMLElement | null;
    expect(emojiBox).not.toBeNull();
    expect(emojiBox?.textContent).toBe("🚀");

    // 3. Flushed projectIconCache restores from persistence on remount after clearing queryClient without refetching.
    await projectIconCache.flush();
    await act(async () => {
      root?.render(null);
    });
    queryClient.clear();
    await projectIconCache.restore();
    await act(async () => {
      root?.render(
        <PluginInstallationProvider plugin={plugin}>
          <Screen project={alphaRef} testID="alpha-restored-icon" />
        </PluginInstallationProvider>,
      );
    });
    await expect
      .poll(() => container?.querySelector('[data-testid="alpha-restored-icon"] img'))
      .not.toBeNull();
    expect(iconFetches).toBe(1);
  });
});
