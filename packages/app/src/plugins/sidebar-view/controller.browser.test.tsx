import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { pluginRegistry } from "../registry";
import type { InstalledPlugin } from "../types";
import { SidebarViewSlot } from "./index";
import { createPluginSidebarViewController, defaultSidebarViewSelectionStore } from "./selection";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => vi.stubGlobal("React", React));

const noop = () => {};

const SILENT_TOASTS: ToastApi = {
  show: () => () => {},
  copied: () => {},
  error: () => {},
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
  await defaultSidebarViewSelectionStore.setSelection("default");
});

function makePlugin(
  id: string,
  serverId: string,
  sidebarViews: InstalledPlugin["sidebarViews"],
): InstalledPlugin {
  return {
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    id,
    serverId,
    clientBundle: "bundle",
    queryClient: new QueryClient(),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: `sidebar-view-ctrl-test-${id}`,
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => undefined,
    settingsScreens: [],
    surfaces: [],
    sidebarViews,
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

describe("SidebarViewSlot with client.sidebarView controller", () => {
  it("switches between default fallback and the plugin view via select, toggle, and selectDefault", async () => {
    const owned = new Set(["agents"]);
    const plugin = makePlugin("nav-plugin", "srv-1", [
      {
        id: "agents",
        title: "Agents View",
        Component: () => <Text>Plugin Agents View</Text>,
      },
    ]);
    vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue([plugin]);
    vi.spyOn(pluginRegistry, "subscribe").mockImplementation(() => () => {});

    const controller = createPluginSidebarViewController({
      pluginId: plugin.id,
      isOwnedViewId: (id) => owned.has(id),
      isStopped: () => plugin.lifetime.signal.aborted,
      signal: plugin.lifetime.signal,
      store: defaultSidebarViewSelectionStore,
    });

    const listener = vi.fn();
    const unsubscribe = controller.subscribe(listener);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <ToastApiProvider api={SILENT_TOASTS}>
              <SidebarViewSlot dismiss={noop}>
                <Text>Default Sidebar List</Text>
              </SidebarViewSlot>
            </ToastApiProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );
    });

    // Registering never auto-switches.
    await expect.element(page.getByText("Default Sidebar List")).toBeVisible();
    expect(controller.isActive("agents")).toBe(false);
    expect(controller.isActive("default")).toBe(true);

    await act(async () => {
      await controller.select("agents");
    });
    await expect.element(page.getByText("Plugin Agents View")).toBeVisible();
    expect(controller.isActive("agents")).toBe(true);
    expect(controller.isActive("default")).toBe(false);

    await act(async () => {
      await controller.toggle("agents");
    });
    await expect.element(page.getByText("Default Sidebar List")).toBeVisible();
    expect(controller.isActive("agents")).toBe(false);

    await act(async () => {
      await controller.toggle("agents");
    });
    await expect.element(page.getByText("Plugin Agents View")).toBeVisible();
    expect(controller.isActive("agents")).toBe(true);

    await act(async () => {
      await controller.selectDefault();
    });
    await expect.element(page.getByText("Default Sidebar List")).toBeVisible();
    expect(controller.isActive("default")).toBe(true);
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(4);

    unsubscribe();
  });
});
