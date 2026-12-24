import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import React from "react";
import { Text, View } from "react-native";
import { useSafeAreaInsets, type EdgeInsets } from "react-native-safe-area-context";
import { beforeEach, describe, it, vi } from "vitest";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
} from "@/panels/pane-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import type { InstalledPlugin } from "@/plugins/types";
import {
  expectClearsBottomInset,
  expectConsumesBottomInsetOnce,
  expectPreservesZeroBottomInset,
} from "@/test/safe-area-inset";
import { workspaceRef } from "@/workspace/ref";
import type { PluginFilePanel } from "./panels";
import { PluginFilePanelHost } from "./plugin-host";
import { testPane } from "@/test/pane";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "file-panel-safe-area-server";
const WORKSPACE_ID = "file-panel-safe-area-workspace";
const FILL_STYLE = { flex: 1, minHeight: 0 };
const BAR_STYLE = { padding: 12 };
const INSETS_48: EdgeInsets = { top: 24, right: 0, bottom: 48, left: 0 };
const INSETS_34: EdgeInsets = { top: 47, right: 0, bottom: 34, left: 0 };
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

const PANE = testPane({
  workspace: workspaceRef(SERVER_ID, WORKSPACE_ID),
  tabId: "file-tab-1",
  target: { kind: "file", path: "/repo/notes.md" },
  state: null,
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
  return {
    id: "plugin:test-plugin/notes",
    builtin: false,
    files: contribution.files,
    plugin,
    contribution,
  };
}

function createFilePanelProbe() {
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

  return {
    renderSubject: () => (
      <CoreRegistriesProvider>
        <PaneProvider {...PANE}>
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
    ),
    barTestID: "file-panel-bottom-bar",
    descendantTestID: "file-panel-descendant-insets",
  };
}

describe("PluginFilePanelHost bottom safe-area inset (browser)", () => {
  it.each([
    { label: "48", insets: INSETS_48 },
    { label: "34", insets: INSETS_34 },
  ])(
    "clears bottom=$label relative to zero inset and zeroes descendant bottom inset",
    ({ insets }) => {
      expectClearsBottomInset({
        ...createFilePanelProbe(),
        insets,
        expectedDescendantInsets: `${insets.top}|0`,
      });
    },
  );

  it("consumes bottom safe-area inset once when nested inside SheetBottomInset", () => {
    expectConsumesBottomInsetOnce({
      ...createFilePanelProbe(),
      insets: INSETS_48,
      expectedDescendantInsets: "24|0",
    });
  });

  it("preserves zero bottom inset for descendants when insets.bottom is 0", () => {
    expectPreservesZeroBottomInset({
      ...createFilePanelProbe(),
      expectedDescendantInsets: "0|0",
    });
  });
});
