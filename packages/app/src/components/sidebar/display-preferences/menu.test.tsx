/**
 * @vitest-environment jsdom
 */
import React, { type ReactNode } from "react";
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { Text, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarModelProvider } from "@/components/sidebar/sidebar-model";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { useSidebarGrouping } from "@/components/sidebar/use-sidebar-grouping";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { pluginRegistry } from "@/plugins/registry";
import { SidebarViewPicker, SidebarViewSlot, type SidebarViewEntry } from "@/plugins/sidebar-view";
import type { InstalledPlugin } from "@/plugins/types";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { SidebarDisplayPreferencesMenu } from "./menu";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const noop = () => undefined;
const sidebarBoxStyle = { width: 280, height: 600 } as const;

let queryClient: QueryClient;
let toastErrors: string[];
let toastApi: ToastApi;

function makePlugin(
  id: string,
  views: InstalledPlugin["sidebarViews"],
  serverId = "host-a",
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
        clientId: `sidebar-display-menu-test-${id}`,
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
    sidebarViews: views,
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    attachmentSources: [],
    themes: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
  };
}

function setInstalledPlugins(plugins: InstalledPlugin[]) {
  vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue(plugins);
  vi.spyOn(pluginRegistry, "subscribe").mockImplementation(() => () => {});
}

function renderPluginHeader(entry: SidebarViewEntry) {
  return (
    <SidebarSectionHeader title={entry.title} testID="plugin-sidebar-section-header">
      <SidebarDisplayPreferencesMenu />
    </SidebarSectionHeader>
  );
}

function DefaultSidebarContent() {
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  return (
    <View testID="default-sidebar-content">
      <SidebarSectionHeader title="Workspaces">
        <SidebarDisplayPreferencesMenu />
      </SidebarSectionHeader>
      <Text testID="default-group-mode">{`mode:${groupMode}`}</Text>
    </View>
  );
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toastApi}>
        <SidebarModelProvider active>{children}</SidebarModelProvider>
      </ToastApiProvider>
    </QueryClientProvider>
  );
}

function TestHarness({ includePicker = false }: { includePicker?: boolean }) {
  return (
    <Providers>
      <View style={sidebarBoxStyle}>
        <SidebarViewSlot dismiss={noop} renderHeader={renderPluginHeader}>
          <DefaultSidebarContent />
        </SidebarViewSlot>
      </View>
      {includePicker ? (
        <View testID="settings-sidebar-view-picker">
          <SidebarViewPicker />
        </View>
      ) : null}
    </Providers>
  );
}

async function openGroupingPage() {
  fireEvent.click(await screen.findByTestId("sidebar-display-preferences-menu"));
  fireEvent.click(await screen.findByTestId("sidebar-display-grouping"));
  await screen.findByTestId("sidebar-grouping-project");
}

beforeEach(async () => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  toastErrors = [];
  toastApi = {
    show: () => noop,
    error: (message: string) => {
      toastErrors.push(message);
    },
    copied: noop,
  };
  await AsyncStorage.clear();
  useSidebarViewStore.setState({
    groupMode: "project",
    workspaceSort: "manual",
    showBackground: false,
    hostFilters: [],
    projectFilters: [],
    labelFilter: { labels: [] },
  });
});

afterEach(async () => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
  await AsyncStorage.clear();
});

describe("useSidebarGrouping", () => {
  it("keeps state and callback identity stable across rerenders when nothing changed", async () => {
    setInstalledPlugins([]);
    queryClient.setQueryData(["sidebar.view"], "default");
    const { result, rerender } = renderHook(() => useSidebarGrouping(), { wrapper: Providers });

    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    expect(result.current.setGrouping).toBe(first.setGrouping);
    expect(result.current.selectSidebarView).toBe(first.selectSidebarView);
  });
});

describe("SidebarDisplayPreferencesMenu plugin sidebar views", () => {
  it("keeps Grouping limited to Project and Status when no plugin sidebar views are installed", async () => {
    setInstalledPlugins([]);
    render(<TestHarness />);

    await screen.findByTestId("default-sidebar-content");
    fireEvent.click(screen.getByTestId("sidebar-display-preferences-menu"));

    const groupingRow = await screen.findByTestId("sidebar-display-grouping");
    expect(groupingRow.textContent).toContain("Project");

    fireEvent.click(groupingRow);
    const projectItem = await screen.findByTestId("sidebar-grouping-project");
    const statusItem = screen.getByTestId("sidebar-grouping-status");
    expect(projectItem.getAttribute("aria-checked")).toBe("true");
    expect(statusItem.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByTestId("sidebar-grouping-plugin-views-separator")).toBeNull();
  });

  it("switches between built-in groupings and plugin sidebar views and stays in sync with Settings", async () => {
    setInstalledPlugins([
      makePlugin("example", [
        {
          id: "board",
          title: "Board view",
          Component: () => <Text testID="board-view-body">Custom board content</Text>,
        },
        {
          id: "terminals",
          title: "Terminals view",
          Component: () => <Text testID="terminals-view-body">Custom terminals content</Text>,
        },
      ]),
    ]);
    render(<TestHarness includePicker />);

    await screen.findByTestId("default-sidebar-content");

    await openGroupingPage();
    const statusOption = screen.getByTestId("sidebar-grouping-status");
    const pluginSeparator = screen.getByTestId("sidebar-grouping-plugin-views-separator");
    const boardOption = screen.getByTestId("sidebar-grouping-plugin-example-board");
    expect(statusOption.compareDocumentPosition(pluginSeparator)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(pluginSeparator.compareDocumentPosition(boardOption)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(boardOption.textContent).toContain("Board view");
    expect(screen.getByTestId("sidebar-grouping-plugin-example-terminals").textContent).toContain(
      "Terminals view",
    );

    fireEvent.click(screen.getByTestId("sidebar-grouping-plugin-example-board"));

    // Plugin view renders with the header + display preferences button still accessible.
    await screen.findByTestId("plugin-sidebar-view");
    expect(screen.getByTestId("board-view-body").textContent).toBe("Custom board content");
    expect(screen.getByTestId("plugin-sidebar-section-header").textContent).toBe("Board view");
    expect(screen.queryByTestId("default-sidebar-content")).toBeNull();
    expect(screen.getByTestId("sidebar-display-preferences-menu").getAttribute("aria-label")).toBe(
      "Display preferences",
    );

    // Settings > Sidebar > Sidebar view reflects the same selection.
    await waitFor(() => {
      expect(screen.getByTestId("settings-sidebar-view-picker").textContent).toContain(
        "Board view",
      );
    });

    // Reopening display preferences shows the active plugin view title on Grouping,
    // hides default-list-only rows, and checks only the active plugin view.
    fireEvent.click(screen.getByTestId("sidebar-display-preferences-menu"));
    const groupingRow = await screen.findByTestId("sidebar-display-grouping");
    expect(groupingRow.textContent).toContain("Board view");
    expect(screen.queryByTestId("sidebar-display-title-source")).toBeNull();
    expect(screen.queryByTestId("sidebar-display-show")).toBeNull();

    fireEvent.click(groupingRow);
    await screen.findByTestId("sidebar-grouping-project");
    expect(screen.getByTestId("sidebar-grouping-project").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(screen.getByTestId("sidebar-grouping-status").getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(
      screen.getByTestId("sidebar-grouping-plugin-example-board").getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      screen.getByTestId("sidebar-grouping-plugin-example-terminals").getAttribute("aria-checked"),
    ).toBe("false");

    // Switching directly to another plugin sidebar view from Grouping works in one step.
    fireEvent.click(screen.getByTestId("sidebar-grouping-plugin-example-terminals"));
    await screen.findByTestId("terminals-view-body");
    expect(screen.getByTestId("plugin-sidebar-section-header").textContent).toBe("Terminals view");
    await waitFor(() => {
      expect(screen.getByTestId("settings-sidebar-view-picker").textContent).toContain(
        "Terminals view",
      );
    });

    // Selecting Status resets sidebar.view back to "default" and updates groupMode.
    await openGroupingPage();
    fireEvent.click(screen.getByTestId("sidebar-grouping-status"));

    await screen.findByTestId("default-sidebar-content");
    expect(screen.getByTestId("default-group-mode").textContent).toBe("mode:status");
    expect(screen.queryByTestId("plugin-sidebar-view")).toBeNull();
    expect(await AsyncStorage.getItem("sidebar.view")).toBe("default");

    await waitFor(() => {
      expect(screen.getByTestId("settings-sidebar-view-picker").textContent).toContain(
        "Default view",
      );
    });

    fireEvent.click(screen.getByTestId("sidebar-display-preferences-menu"));
    const reopenedGroupingRow = await screen.findByTestId("sidebar-display-grouping");
    expect(reopenedGroupingRow.textContent).toContain("Status");
    expect(screen.getByTestId("sidebar-display-title-source").textContent).toContain("Title");
    expect(screen.getByTestId("sidebar-display-show").textContent).toContain("Show");
  });

  it("falls back cleanly when a stored plugin view is disabled and clears it on grouping change", async () => {
    setInstalledPlugins([]);
    await AsyncStorage.setItem("sidebar.view", "example/disabled");
    render(<TestHarness />);

    await screen.findByTestId("default-sidebar-content");
    fireEvent.click(screen.getByTestId("sidebar-display-preferences-menu"));
    const groupingRow = await screen.findByTestId("sidebar-display-grouping");
    expect(groupingRow.textContent).toContain("Project");

    fireEvent.click(groupingRow);
    const projectItem = await screen.findByTestId("sidebar-grouping-project");
    expect(projectItem.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByTestId("sidebar-grouping-status"));
    await waitFor(async () => {
      expect(await AsyncStorage.getItem("sidebar.view")).toBe("default");
    });
    expect(screen.getByTestId("default-group-mode").textContent).toBe("mode:status");
  });

  it("surfaces a toast error and preserves groupMode when saving a sidebar view selection fails", async () => {
    setInstalledPlugins([
      makePlugin("example", [
        {
          id: "board",
          title: "Board view",
          Component: () => <Text testID="board-view-body">Custom board content</Text>,
        },
      ]),
    ]);
    await AsyncStorage.setItem("sidebar.view", "example/board");

    render(<TestHarness />);
    await screen.findByTestId("board-view-body");

    await openGroupingPage();
    const originalSetItem = AsyncStorage.setItem.bind(AsyncStorage);
    vi.spyOn(AsyncStorage, "setItem").mockImplementation(async (storageKey, value) => {
      if (storageKey === "sidebar.view") {
        throw new Error("Storage unavailable");
      }
      return originalSetItem(storageKey, value);
    });
    fireEvent.click(screen.getByTestId("sidebar-grouping-status"));

    await waitFor(() => {
      expect(toastErrors).toEqual(["Storage unavailable"]);
    });
    expect(screen.getByTestId("board-view-body").textContent).toBe("Custom board content");
    expect(useSidebarViewStore.getState().groupMode).toBe("project");
  });

  it("keeps the display preferences menu accessible when the active plugin sidebar view throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    setInstalledPlugins([
      makePlugin("example", [
        {
          id: "broken",
          title: "Broken view",
          Component() {
            throw new Error("View exploded");
          },
        },
      ]),
    ]);
    await AsyncStorage.setItem("sidebar.view", "example/broken");
    render(<TestHarness />);

    await screen.findByText("Sidebar view failed to load.");
    expect(screen.getByTestId("sidebar-display-preferences-menu").getAttribute("aria-label")).toBe(
      "Display preferences",
    );

    await openGroupingPage();
    fireEvent.click(screen.getByTestId("sidebar-grouping-project"));

    await screen.findByTestId("default-sidebar-content");
    expect(await AsyncStorage.getItem("sidebar.view")).toBe("default");
    consoleError.mockRestore();
  });
});
