import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import {
  SafeAreaInsetsContext,
  useSafeAreaInsets,
  type EdgeInsets,
} from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SheetBottomInset } from "@/components/adaptive-modal-sheet";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import type { InstalledPlugin } from "@/plugins/types";
import { workspaceRef } from "@/workspace/ref";
import type { PluginFilePanel } from "./panels";
import { PluginFilePanelHost } from "./plugin-host";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "file-panel-safe-area-server";
const WORKSPACE_ID = "file-panel-safe-area-workspace";
const FRAME_HEIGHT = 600;
const FILL_STYLE = { flex: 1, minHeight: 0 };
const BAR_STYLE = { padding: 12 };
const INSETS_48: EdgeInsets = { top: 24, right: 0, bottom: 48, left: 0 };
const INSETS_34: EdgeInsets = { top: 47, right: 0, bottom: 34, left: 0 };
const INSETS_0: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const FILE_PARAMS = { path: "/repo/notes.md" };
const FILE_THEME = {} as PluginFilePanelProps["theme"];
const FILE_HOST = { id: SERVER_ID, label: "local" };
const FILE_LAYOUT = { compact: true, platform: "android" as const };
const noop = () => {};

const fakeDaemon = new DaemonClient({
  url: "ws://127.0.0.1:1",
  clientId: "file-panel-safe-area-test",
  reconnect: { enabled: false },
});

const fakeFile: PluginFilePanelProps["file"] = {
  path: "/repo/notes.md",
  name: "notes.md",
  kind: "text",
  size: 12,
  mtimeMs: 0,
  readText: async () => "hello",
  writeText: async () => undefined,
  getUrl: async () => "file:///repo/notes.md",
  subscribe: () => noop,
} as unknown as PluginFilePanelProps["file"];

const PANE_CONTEXT_VALUE: PaneContextValue = {
  workspace: workspaceRef(SERVER_ID, WORKSPACE_ID),
  host: "main",
  tabId: "file-tab-1",
  target: { kind: "file", path: "/repo/notes.md" },
  state: null,
  openTab: noop,
  openPreferredTarget: noop,
  closeCurrentTab: noop,
  retargetCurrentTab: noop,
  setCurrentTabState: noop,
  openFileInWorkspace: noop,
  openImportSheet: noop,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function createPluginFilePanel(
  Component: React.ComponentType<PluginFilePanelProps>,
): PluginFilePanel {
  const contribution = {
    id: "notes",
    title: "Notes",
    icon: "FileText" as const,
    files: { extensions: ["md"] },
    Component,
  };
  const plugin: InstalledPlugin = {
    id: "test-plugin",
    serverId: SERVER_ID,
    clientBundle: "",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => noop }),
    queryClient: new QueryClient(),
    paseo: createPaseoApi(fakeDaemon),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: noop,
    settingsScreens: [],
    surfaces: [],
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [contribution],
    composerItems: [],
    composerSections: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [],
    actions: [],
    keybindings: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    attachmentSources: [],
    themes: [],
    chatFooterItems: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
  };
  return {
    id: "plugin:test-plugin/notes",
    builtin: false,
    files: contribution.files,
    plugin,
    contribution,
  };
}

function mountFilePanel(insets: EdgeInsets, options?: { insideSheet?: boolean }) {
  const panel = createPluginFilePanel(function ProbeFilePanel() {
    const descendantInsets = useSafeAreaInsets();
    return (
      <View style={FILL_STYLE}>
        <View style={FILL_STYLE}>
          <Text testID="file-panel-descendant-insets">
            {`${descendantInsets.top}|${descendantInsets.bottom}`}
          </Text>
        </View>
        <View testID="file-panel-bottom-bar" style={BAR_STYLE}>
          <Text>Save</Text>
        </View>
      </View>
    );
  });

  container = document.createElement("div");
  container.style.width = "390px";
  container.style.height = `${FRAME_HEIGHT}px`;
  container.style.display = "flex";
  container.style.flexDirection = "column";
  document.body.appendChild(container);
  root = createRoot(container);

  const hostNode = (
    <CoreRegistriesProvider>
      <PaneProvider value={PANE_CONTEXT_VALUE}>
        <PaneFocusProvider
          value={createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true })}
        >
          <PluginFilePanelHost
            panel={panel}
            file={fakeFile}
            params={FILE_PARAMS}
            revision={1}
            workspaceId={WORKSPACE_ID}
            theme={FILE_THEME}
            host={FILE_HOST}
            layout={FILE_LAYOUT}
          />
        </PaneFocusProvider>
      </PaneProvider>
    </CoreRegistriesProvider>
  );
  const tree = options?.insideSheet ? (
    <SheetBottomInset style={FILL_STYLE} testID="sheet-body">
      {hostNode}
    </SheetBottomInset>
  ) : (
    hostNode
  );
  act(() =>
    root?.render(
      <SafeAreaInsetsContext.Provider value={insets}>{tree}</SafeAreaInsetsContext.Provider>,
    ),
  );
  return container;
}

function queryEl(host: HTMLElement, testID: string): HTMLElement {
  const el = host.querySelector(`[data-testid="${testID}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`Missing element ${testID}`);
  return el;
}

describe("PluginFilePanelHost bottom safe-area inset (browser)", () => {
  it.each([
    { label: "48", insets: INSETS_48 },
    { label: "34", insets: INSETS_34 },
  ])("pads file panel bottom=$label and clears layout below bottom bar", ({ insets }) => {
    const host = mountFilePanel(insets);

    const frameRect = host.getBoundingClientRect();
    const boundary = queryEl(host, "plugin-file-panel-safe-area");
    const barRect = queryEl(host, "file-panel-bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(boundary).paddingBottom).toBe(`${insets.bottom}px`);
    expect(barRect.bottom).toBeLessThanOrEqual(frameRect.bottom - insets.bottom + 1);
    expect(barRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - insets.bottom - 1);
    expect(queryEl(host, "file-panel-descendant-insets").textContent).toBe(`${insets.top}|0`);
  });

  it("does not double-pad when nested inside SheetBottomInset", () => {
    const host = mountFilePanel(INSETS_48, { insideSheet: true });

    const frameRect = host.getBoundingClientRect();
    const sheet = queryEl(host, "sheet-body");
    const boundary = queryEl(host, "plugin-file-panel-safe-area");
    const barRect = queryEl(host, "file-panel-bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(sheet).paddingBottom).toBe("48px");
    expect(getComputedStyle(boundary).paddingBottom).toBe("0px");
    expect(barRect.bottom).toBeLessThanOrEqual(frameRect.bottom - 48 + 1);
    expect(barRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - 48 - 1);
    expect(queryEl(host, "file-panel-descendant-insets").textContent).toBe("24|0");
  });

  it("adds no bottom padding when insets.bottom is 0", () => {
    const host = mountFilePanel(INSETS_0);

    const frameRect = host.getBoundingClientRect();
    const boundary = queryEl(host, "plugin-file-panel-safe-area");
    const barRect = queryEl(host, "file-panel-bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(boundary).paddingBottom).toBe("0px");
    expect(barRect.bottom).toBeLessThanOrEqual(frameRect.bottom + 1);
    expect(barRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - 1);
    expect(queryEl(host, "file-panel-descendant-insets").textContent).toBe("0|0");
  });
});
