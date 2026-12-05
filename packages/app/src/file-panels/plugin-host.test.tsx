/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { createPaseoApi } from "@getpaseo/client";
import { QueryClient } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import {
  SafeAreaInsetsContext,
  useSafeAreaInsets,
  type EdgeInsets,
} from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SheetBottomInset } from "@/components/adaptive-modal-sheet";
import { PaneProvider } from "@/panels/pane-context";
import type { InstalledPlugin } from "@/plugins/types";
import type { PluginFilePanel } from "./panels";
import { PluginFilePanelHost } from "./plugin-host";

const SERVER_ID = "server-file-panel-test";
const WORKSPACE_ID = "workspace-file-panel-test";

const fakeDaemon = {
  observeEvents: () => ({
    ready: Promise.resolve({ subscriptionId: "events" }),
    subscribe: () => () => undefined,
    release: async () => undefined,
  }),
} as unknown as DaemonClient;

const fakeFile: PluginFilePanelProps["file"] = {
  path: "/repo/notes.md",
  name: "notes.md",
  kind: "text",
  size: 12,
  mtimeMs: 0,
  readText: async () => "hello",
  writeText: async () => undefined,
  getUrl: async () => "file:///repo/notes.md",
  subscribe: () => () => undefined,
} as unknown as PluginFilePanelProps["file"];

const PANE_CONTEXT_VALUE = {
  serverId: SERVER_ID,
  workspaceId: WORKSPACE_ID,
  host: "main" as const,
  tabId: "file-tab-1",
  target: { kind: "file" as const, path: "/repo/notes.md" },
  state: null,
  openTab: () => {},
  openPreferredTarget: () => {},
  closeCurrentTab: () => {},
  retargetCurrentTab: () => {},
  setCurrentTabState: () => {},
  openFileInWorkspace: () => {},
  openImportSheet: () => {},
};
const FILE_PARAMS = { path: "/repo/notes.md" };
const FILE_THEME = {} as PluginFilePanelProps["theme"];
const FILE_HOST = { id: SERVER_ID, label: "local" };
const FILE_LAYOUT = { compact: true, platform: "android" as const };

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
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: createPaseoApi(fakeDaemon),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => undefined,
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
    commandCenterItems: [],
    clientSlashCommands: [],
    attachmentSources: [],
    themes: [],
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

describe("PluginFilePanelHost bottom safe-area inset", () => {
  const roots: Root[] = [];
  const containers: HTMLElement[] = [];

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    for (const container of containers.splice(0)) container.remove();
    vi.unstubAllGlobals();
  });

  async function mountFilePanel(insets: EdgeInsets, options?: { insideSheet?: boolean }) {
    const container = document.createElement("div");
    containers.push(container);
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    const panel = createPluginFilePanel(function SafeAreaProbeFilePanel() {
      const descendantInsets = useSafeAreaInsets();
      return (
        <Text testID="file-panel-descendant-insets">
          {`${descendantInsets.top}|${descendantInsets.bottom}`}
        </Text>
      );
    });

    const host = (
      <PaneProvider value={PANE_CONTEXT_VALUE}>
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
      </PaneProvider>
    );

    const tree = options?.insideSheet ? (
      <SheetBottomInset testID="sheet-body">{host}</SheetBottomInset>
    ) : (
      host
    );

    await act(async () => {
      root.render(
        <SafeAreaInsetsContext.Provider value={insets}>{tree}</SafeAreaInsetsContext.Provider>,
      );
    });

    return container;
  }

  it.each([48, 34])(
    "applies paddingBottom=%i on PluginFilePanelHost and zeroes descendant bottom inset",
    async (bottom) => {
      const container = await mountFilePanel({ top: 24, right: 0, bottom, left: 0 });
      const boundary = container.querySelector(
        '[data-testid="plugin-file-panel-safe-area"]',
      ) as HTMLElement | null;
      expect(boundary).toBeInstanceOf(HTMLElement);
      expect(boundary?.style.paddingBottom).toBe(`${bottom}px`);
      expect(
        container.querySelector('[data-testid="file-panel-descendant-insets"]')?.textContent,
      ).toBe("24|0");
    },
  );

  it("does not double-pad when nested inside SheetBottomInset", async () => {
    const container = await mountFilePanel(
      { top: 24, right: 0, bottom: 48, left: 0 },
      { insideSheet: true },
    );
    const sheet = container.querySelector('[data-testid="sheet-body"]') as HTMLElement | null;
    const boundary = container.querySelector(
      '[data-testid="plugin-file-panel-safe-area"]',
    ) as HTMLElement | null;
    expect(sheet?.style.paddingBottom).toBe("48px");
    expect(boundary).toBeInstanceOf(HTMLElement);
    expect(boundary?.style.paddingBottom).toBe("");
    expect(
      container.querySelector('[data-testid="file-panel-descendant-insets"]')?.textContent,
    ).toBe("24|0");
  });

  it("adds no bottom padding when insets.bottom is 0", async () => {
    const container = await mountFilePanel({ top: 0, right: 0, bottom: 0, left: 0 });
    const boundary = container.querySelector(
      '[data-testid="plugin-file-panel-safe-area"]',
    ) as HTMLElement | null;
    expect(boundary).toBeInstanceOf(HTMLElement);
    expect(boundary?.style.paddingBottom).toBe("");
    expect(
      container.querySelector('[data-testid="file-panel-descendant-insets"]')?.textContent,
    ).toBe("0|0");
  });
});
