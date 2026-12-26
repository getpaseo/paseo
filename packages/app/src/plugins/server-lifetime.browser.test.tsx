import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, createRef, useCallback, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, Text, View } from "react-native";
import { SafeAreaInsetsContext, type EdgeInsets } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
} from "@/panels/pane-context";
import {
  getHostRuntimeStore,
  type HostRuntimeConnectionStatus,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { seedSessionHosts, seedSessionWorkspaces } from "@/test/seed-session";
import { workspaceRef } from "@/workspace/ref";
import { pluginButtonStore } from "./buttons";
import { PluginHeaderButtons } from "./buttons/view";
import { usePluginAttachmentPicker } from "./attachments/picker";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginRegistry } from "./registry";
import { createHostServerChannel } from "./server-channel";
import { PluginSettingsContent } from "./settings";
import { groupPluginSidebarItems } from "./sidebar-groups";
import { PluginSidebarItem } from "./sidebar-items";
import { PluginSurfaceScreenView } from "./surface-screen";
import { PluginTimelineItemView } from "./timeline/view";
import { pluginWorkspaceLayoutSource } from "./workspace-layout";
import { pluginPanelRegistration } from "./workspace-panels/panel";
import { testPane } from "@/test/pane";
import { catalogFixture } from "@/plugins/catalog-fixture";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "server-lifetime-browser-host";
const WORKSPACE_ID = "server-lifetime-workspace";
const WORKSPACE_KEY = `${SERVER_ID}:${WORKSPACE_ID}`;
const PLUGIN_ID = "server-lifetime-plugin";
const INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const IDENTITY = { kind: "surface" as const, id: "main" };
const SCREEN_PARAMS = {};
const TIMELINE_ITEM = {
  kind: "plugin" as const,
  id: "tl-1",
  pluginId: PLUGIN_ID,
  pluginItemId: "tl-1",
  itemKind: "probe-card",
  version: 1,
  data: { label: "ok" },
  timestamp: new Date("2026-01-01T00:00:00.000Z"),
};
const noop = () => {};

function buildPane(tab: ReturnType<typeof collectAllTabs>[number]) {
  return testPane({
    workspace: workspaceRef(SERVER_ID, WORKSPACE_ID),
    tabId: tab.tabId,
    target: tab.target,
    state: tab.state,
    panelRevision: 1,
  });
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function setHostRuntimeState(
  serverId: string,
  patch: { client: DaemonClient | null; connectionStatus: HostRuntimeConnectionStatus },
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
        next: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot(patch);
}

function createFakeClient(name: string) {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:1/${name}`,
    clientId: `server-lifetime-${name}`,
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    observeEvents: () => ({
      subscriptionId: `events-${name}`,
      ready: Promise.resolve({ subscriptionId: `events-${name}` }),
      subscribe: () => noop,
      release: async () => undefined,
    }),
    invokePluginRpc: async (_pluginId: string, method: string, input: unknown) => ({
      from: name,
      method,
      input,
    }),
  });
  return client;
}

function workspaceDescriptor(): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: WORKSPACE_ID,
    projectId: "project-1",
    projectDisplayName: "project",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "done",
    diffStat: null,
    scripts: [],
    statusEnteredAt: null,
    archivingAt: null,
  };
}

function createStatefulProbe(id: string, counts: { mounts: number; unmounts: number }) {
  return function StatefulProbe() {
    const [count, setCount] = useState(0);
    const increment = useCallback(() => setCount((n) => n + 1), []);
    useEffect(() => {
      counts.mounts += 1;
      return () => {
        counts.unmounts += 1;
      };
    }, []);
    return (
      <View>
        <Text testID={`${id}-count`}>{String(count)}</Text>
        <Pressable testID={`${id}-inc`} onPress={increment}>
          <Text>Increment</Text>
        </Pressable>
      </View>
    );
  };
}

function queryEl(host: HTMLElement, testID: string): HTMLElement {
  const el = host.querySelector(`[data-testid="${testID}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`Missing element ${testID}`);
  return el;
}

function installProbePlugin(c1: DaemonClient) {
  const channel = createHostServerChannel(getHostRuntimeStore(), SERVER_ID);
  pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
  const entry = catalogFixture({
    id: PLUGIN_ID,
    requirements: { paseo: ">=0.8.0" },
    clientBundle: `(function(require) {
      const React = require("react");
      const { Text } = require("react-native");
      function Placeholder() { return React.createElement(Text, null, "placeholder"); }
      return { default: function(plugin) {
        plugin.addScreen({ id: "main", title: "Probe Screen", Component: Placeholder });
        plugin.addWorkspacePanel({ id: "panel", title: "Probe Panel", icon: "Blocks", Component: Placeholder });
        plugin.addSidebarHeaderItem({ id: "nav", title: "Probe Nav", Component: Placeholder });
        plugin.addSettingsScreen({ id: "prefs", title: "Probe Settings", icon: "Settings", Component: Placeholder });
        plugin.addTimelineRenderer({
          kind: "probe-card",
          version: 1,
          schema: { safeParse: (v) => ({ success: true, data: v }) },
          Component: Placeholder,
        });
        return function() {};
      }};
    })`,
  });
  pluginRegistry.installCatalog(SERVER_ID, [entry], {
    client: c1,
    channel,
    audio: { play: async () => 0 },
  });
  const plugin = pluginRegistry.getSnapshot().find((p) => p.id === PLUGIN_ID);
  if (!plugin) throw new Error("Failed to install probe plugin");
  return { plugin, entry, channel };
}

describe("mounted plugin UI surfaces stay mounted across C1 -> null -> C2", () => {
  beforeEach(async () => {
    await vi.waitFor(() => expect(useWorkspaceLayoutStore.persist.hasHydrated()).toBe(true));
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    useWorkspaceLayoutStore.setState({
      layoutMode: "split-panes",
      sheetsByWorkspace: {},
      layoutByWorkspace: {},
      splitSizesByWorkspace: {},
      explorerSidebarPaneIdByWorkspace: {},
      sidePaneIdByWorkspace: {},
      hiddenAgentIdsByWorkspace: {},
      pinnedAgentIdsByWorkspace: {},
      focusRestorationByWorkspace: {},
      panelRevisionByWorkspace: {},
    });
    seedSessionHosts([SERVER_ID]);
    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
    );
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: SERVER_ID,
      version: "0.20.3",
      features: { plugins: true, pluginSettings: true },
    });
    seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, workspaceDescriptor()]]));
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    seedSessionHosts([]);
  });

  it("preserves local React state on screen, workspace panel, sidebar item, header button, timeline item, and settings across C1 -> null -> C2", async () => {
    const c1 = createFakeClient("c1");
    const c2 = createFakeClient("c2");
    setHostRuntimeState(SERVER_ID, { client: c1, connectionStatus: "online" });

    const { plugin, entry, channel } = installProbePlugin(c1);
    const screenCounts = { mounts: 0, unmounts: 0 };
    const panelCounts = { mounts: 0, unmounts: 0 };
    const sidebarCounts = { mounts: 0, unmounts: 0 };
    const timelineCounts = { mounts: 0, unmounts: 0 };
    const settingsCounts = { mounts: 0, unmounts: 0 };
    const buttonCounts = { mounts: 0, unmounts: 0 };

    plugin.surfaces[0] = {
      ...plugin.surfaces[0]!,
      Component: createStatefulProbe("screen", screenCounts),
    };
    plugin.workspacePanels[0] = {
      ...plugin.workspacePanels[0]!,
      Component: createStatefulProbe("panel", panelCounts),
    };
    plugin.sidebarItems.header[0] = {
      ...plugin.sidebarItems.header[0]!,
      Component: createStatefulProbe("sidebar", sidebarCounts),
    };
    plugin.timelineRenderers[0] = {
      ...plugin.timelineRenderers[0]!,
      Component: createStatefulProbe("timeline", timelineCounts),
    };
    plugin.settingsScreens[0] = {
      ...plugin.settingsScreens[0]!,
      Component: createStatefulProbe("settings", settingsCounts),
    };

    const buttonHandle = pluginButtonStore.addHeaderButton(plugin, {
      id: "probe-btn",
      workspaceId: WORKSPACE_ID,
      button: {
        title: "Probe Action",
        icon: function StatefulButtonIcon() {
          const [ticks, setTicks] = useState(0);
          useEffect(() => {
            buttonCounts.mounts += 1;
            setTicks(1);
            return () => {
              buttonCounts.unmounts += 1;
            };
          }, []);
          return <Text testID="button-icon-ticks">{String(ticks)}</Text>;
        },
        behavior: { kind: "action", onPress: () => undefined },
      },
    });

    const opened = pluginWorkspaceLayoutSource(plugin).layout(WORKSPACE_ID).open({
      panelId: "panel",
    });
    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
    const tab = layout
      ? collectAllTabs(layout.root).find((candidate) => candidate.tabId === opened.tabId)
      : undefined;
    if (!tab) throw new Error("Missing opened panel tab");

    const pane = buildPane(tab);
    const sidebarGroups = groupPluginSidebarItems([plugin], "header");
    const sidebarGroup = sidebarGroups[0]!;
    const fallbackRef = createRef<View | null>();
    const PanelComponent = pluginPanelRegistration.component;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    try {
      act(() => {
        root?.render(
          <CoreRegistriesProvider>
            <ToastProvider>
              <SafeAreaInsetsContext.Provider value={INSETS}>
                <PluginSurfaceScreenView
                  serverId={SERVER_ID}
                  pluginId={PLUGIN_ID}
                  identity={IDENTITY}
                  params={SCREEN_PARAMS}
                  focused
                  onClose={noop}
                />
                <PaneProvider {...pane}>
                  <PaneFocusProvider
                    value={createPaneFocusContextValue({
                      isWorkspaceFocused: true,
                      isPaneFocused: true,
                    })}
                  >
                    <PanelComponent />
                  </PaneFocusProvider>
                </PaneProvider>
                <PluginSidebarItem
                  group={sidebarGroup}
                  section="header"
                  fallbackAnchorRef={fallbackRef}
                />
                <PluginHeaderButtons serverId={SERVER_ID} workspaceId={WORKSPACE_ID} />
                <PluginTimelineItemView
                  serverId={SERVER_ID}
                  agentId="agent-1"
                  item={TIMELINE_ITEM}
                />
                <PluginSettingsContent
                  serverId={SERVER_ID}
                  pluginId={PLUGIN_ID}
                  screenId="prefs"
                  onSelectScreen={noop}
                />
              </SafeAreaInsetsContext.Provider>
            </ToastProvider>
          </CoreRegistriesProvider>,
        );
      });

      // Mutate local React state on every mounted surface while connected on C1.
      for (const id of ["screen", "panel", "sidebar", "timeline", "settings"]) {
        act(() => {
          queryEl(container!, `${id}-inc`).click();
        });
        expect(queryEl(container!, `${id}-count`).textContent).toBe("1");
      }
      expect(queryEl(container!, "button-icon-ticks").textContent).toBe("1");
      await expect(plugin.invoke("ping", { step: 1 })).resolves.toEqual({
        from: "c1",
        method: "ping",
        input: { step: 1 },
      });

      // Failover step 1: C1 -> null, offline. Every surface MUST stay mounted with state intact!
      act(() => {
        setHostRuntimeState(SERVER_ID, { client: null, connectionStatus: "offline" });
      });

      for (const id of ["screen", "panel", "sidebar", "timeline", "settings"]) {
        expect(queryEl(container!, `${id}-count`).textContent).toBe("1");
      }
      expect(queryEl(container!, "button-icon-ticks").textContent).toBe("1");
      expect(screenCounts).toEqual({ mounts: 1, unmounts: 0 });
      expect(panelCounts).toEqual({ mounts: 1, unmounts: 0 });
      expect(sidebarCounts).toEqual({ mounts: 1, unmounts: 0 });
      expect(timelineCounts).toEqual({ mounts: 1, unmounts: 0 });
      expect(settingsCounts).toEqual({ mounts: 1, unmounts: 0 });
      expect(buttonCounts).toEqual({ mounts: 1, unmounts: 0 });
      await expect(plugin.invoke("ping", { step: 2 })).rejects.toThrow("disconnected");

      // Failover step 2: null -> C2, online + catalog re-sync with unchanged bundle.
      act(() => {
        setHostRuntimeState(SERVER_ID, { client: c2, connectionStatus: "online" });
        pluginRegistry.installCatalog(SERVER_ID, [entry], {
          client: c2,
          channel,
          audio: { play: async () => 0 },
        });
      });

      for (const id of ["screen", "panel", "sidebar", "timeline", "settings"]) {
        expect(queryEl(container!, `${id}-count`).textContent).toBe("1");
      }
      expect(queryEl(container!, "button-icon-ticks").textContent).toBe("1");
      expect(screenCounts).toEqual({ mounts: 1, unmounts: 0 });
      expect(panelCounts).toEqual({ mounts: 1, unmounts: 0 });
      expect(sidebarCounts).toEqual({ mounts: 1, unmounts: 0 });
      expect(timelineCounts).toEqual({ mounts: 1, unmounts: 0 });
      expect(settingsCounts).toEqual({ mounts: 1, unmounts: 0 });
      expect(buttonCounts).toEqual({ mounts: 1, unmounts: 0 });
      await expect(plugin.invoke("ping", { step: 3 })).resolves.toEqual({
        from: "c2",
        method: "ping",
        input: { step: 3 },
      });
    } finally {
      act(() => {
        buttonHandle.remove();
      });
    }
  });

  it("refetches a failed offline attachment picker search automatically when the host reconnects", async () => {
    const c1 = createFakeClient("c1");
    const c2 = createFakeClient("c2");
    Object.assign(c2, {
      invokePluginRpc: async () => ({
        items: [
          {
            id: "iss-1",
            identifier: "ENG-1",
            title: "Reconnect works",
            url: "https://example.test/ENG-1",
            text: "Issue ENG-1",
            resourceType: "issue",
          },
        ],
      }),
    });
    setHostRuntimeState(SERVER_ID, { client: c1, connectionStatus: "online" });
    const channel = createHostServerChannel(getHostRuntimeStore(), SERVER_ID);
    pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
    pluginRegistry.installCatalog(
      SERVER_ID,
      [
        catalogFixture({
          id: PLUGIN_ID,
          requirements: { paseo: ">=0.8.0" },
          clientBundle: `(function(require) {
            const { defineRpc } = require("@getpaseo/plugin");
            const { z } = require("zod");
            const search = defineRpc({
              name: "issues.search",
              input: z.object({ query: z.string() }),
              output: z.object({
                items: z.array(
                  z.object({
                    id: z.string(),
                    identifier: z.string(),
                    title: z.string(),
                    url: z.string(),
                    text: z.string(),
                    resourceType: z.string(),
                  }),
                ),
              }),
            });
            return { default: function(plugin) {
              plugin.addAttachmentSource({
                id: "issues",
                title: "Issues",
                icon: "Blocks",
                search,
                pickerTitle: "Attach issue",
                searchPlaceholder: "Search issues",
              });
              return function() {};
            }};
          })`,
        }),
      ],
      { client: c1, channel, audio: { play: async () => 0 } },
    );

    const anchorRef = createRef<View | null>();
    function PickerHost() {
      const { menuItems, picker } = usePluginAttachmentPicker({
        serverId: SERVER_ID,
        targetKey: "composer",
        attachments: [],
        onChangeAttachments: noop,
        anchorRef,
      });
      const openFirst = useCallback(() => {
        menuItems[0]?.onSelect();
      }, [menuItems]);
      return (
        <View ref={anchorRef}>
          <Pressable testID="open-picker" onPress={openFirst}>
            <Text>Open</Text>
          </Pressable>
          {picker}
        </View>
      );
    }

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const appQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    act(() => {
      setHostRuntimeState(SERVER_ID, { client: null, connectionStatus: "offline" });
      root?.render(
        <CoreRegistriesProvider>
          <QueryClientProvider client={appQueryClient}>
            <PickerHost />
          </QueryClientProvider>
        </CoreRegistriesProvider>,
      );
    });
    act(() => {
      queryEl(container!, "open-picker").click();
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain(`Paseo host is disconnected: ${SERVER_ID}`);
    });

    act(() => {
      setHostRuntimeState(SERVER_ID, { client: c2, connectionStatus: "online" });
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("ENG-1 Reconnect works");
    });
  });
});
