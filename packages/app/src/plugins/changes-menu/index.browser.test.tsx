import React, { act, useState } from "react";
import type { Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { PluginChangesMenuContext } from "@getpaseo/plugin/client";
import { defineTranslations } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createRegistriesRoot } from "@/core-actions/testing";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-context";
import { DiffDocumentWorkspaceCacheProvider } from "@/git/diff-document/workspace-cache";
import { ChangesSurface } from "@/git/diff-pane";
import { checkoutDiffQueryKey, checkoutStatusQueryKey } from "@/git/query-keys";
import {
  resetWorkingDiffComparisons,
  selectWorkingDiffComparison,
} from "@/git/working-diff-comparison";
import { defaultChangesState, type ChangesState } from "@/panels/changes/state";
import { useSessionStore } from "@/stores/session-store";
import { pluginRegistry } from "../registry";
import type { InstalledPlugin } from "../types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SAMPLE_FILE: ParsedDiffFile = {
  path: "src/app.ts",
  isNew: false,
  isDeleted: false,
  additions: 1,
  deletions: 1,
  hunks: [
    {
      oldStart: 1,
      oldCount: 2,
      newStart: 1,
      newCount: 2,
      lines: [
        { type: "header", content: "@@ -1,2 +1,2 @@" },
        { type: "context", content: "const a = 1;" },
        { type: "remove", content: "const b = 2;" },
        { type: "add", content: "const b = 3;" },
      ],
    },
  ],
};

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

function makePlugin(
  id: string,
  serverId: string,
  changesMenuItems: InstalledPlugin["changesMenuItems"],
  overrides: Partial<InstalledPlugin> = {},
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
        clientId: `changes-menu-browser-${id}`,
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
    attachmentSources: [],
    themes: [],
    chatFooterItems: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
    changesMenuItems,
    ...overrides,
  };
}

function seedQueryClient() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(checkoutStatusQueryKey("srv-1", "/repo"), {
    requestId: "status-1",
    cwd: "/repo",
    isGit: true,
    hasRemote: false,
    currentBranch: "feat/demo",
    baseRef: "origin/main",
    comparisonBaseRef: "origin/main",
    remoteUrl: null,
    error: null,
  });
  for (const mode of ["all", "uncommitted", "base"] as const) {
    queryClient.setQueryData(
      checkoutDiffQueryKey(
        "srv-1",
        "/repo",
        mode,
        mode === "uncommitted" ? undefined : "origin/main",
        false,
      ),
      {
        requestId: `diff-${mode}`,
        cwd: "/repo",
        files: [SAMPLE_FILE],
        error: null,
      },
    );
  }
  return queryClient;
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  vi.stubGlobal("React", React);
  resetWorkingDiffComparisons();
  useSessionStore.setState((state) => ({
    ...state,
    sessions: {
      "srv-1": {
        serverInfo: {
          features: {
            diffSubscription: true,
          },
        },
      } as unknown as (typeof state.sessions)[string],
    },
  }));
  selectWorkingDiffComparison({
    serverId: "srv-1",
    workspaceId: "ws-1",
    cwd: "/repo",
    comparison: "all",
  });
  container = document.createElement("div");
  container.style.cssText = "width: 900px; height: 700px; display: flex; flex-direction: column;";
  document.body.appendChild(container);
  root = createRegistriesRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  resetWorkingDiffComparisons();
  useSessionStore.setState((state) => ({ ...state, sessions: {} }));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderSurface(
  queryClient: QueryClient,
  toast: ToastApi,
  presentation: "tree" | "combined" = "tree",
) {
  function Host() {
    const [changesState, setChangesState] = useState<ChangesState>(defaultChangesState);
    return (
      <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
        <QueryClientProvider client={queryClient}>
          <ToastApiProvider api={toast}>
            <DiffDocumentWorkspaceCacheProvider>
              <ChangesSurface
                serverId="srv-1"
                workspaceId="ws-1"
                cwd="/repo"
                presentation={presentation}
                state={changesState}
                onStateChange={setChangesState}
              />
            </DiffDocumentWorkspaceCacheProvider>
          </ToastApiProvider>
        </QueryClientProvider>
      </SafeAreaInsetsContext.Provider>
    );
  }
  act(() => root?.render(<Host />));
}

describe("ChangesOptionsMenu plugin items", () => {
  it("renders matching server-scoped items behind a separator, passes accurate context, and isolates errors", async () => {
    const queryClient = seedQueryClient();
    const toastErrors: string[] = [];
    const toast: ToastApi = {
      show: () => () => {},
      copied: () => {},
      error: (msg) => toastErrors.push(msg),
    };
    const seenWhenContexts: PluginChangesMenuContext[] = [];
    const pressedContexts: PluginChangesMenuContext[] = [];
    const messages = defineTranslations({
      resources: {
        en: { action: "Export patch" },
        "zh-CN": { action: "导出补丁" },
      },
    });

    let plugins: InstalledPlugin[] = [
      makePlugin(
        "diff-tools",
        "srv-1",
        [
          {
            id: "export-patch",
            title: messages.message("action"),
            icon: { svg: '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>' },
            when(ctx) {
              seenWhenContexts.push(ctx);
              return ctx.comparison.mode !== "base";
            },
            onPress(ctx) {
              pressedContexts.push(ctx);
            },
          },
          {
            id: "broken-when",
            title: "Broken when",
            when() {
              throw new Error("when boom");
            },
            onPress() {},
          },
          {
            id: "broken-press",
            title: "Broken press",
            icon: "GitCompare",
            async onPress() {
              throw new Error("press boom");
            },
          },
        ],
        { locale: "zh-CN" },
      ),
      makePlugin("other-host", "srv-2", [
        {
          id: "foreign",
          title: "Foreign host item",
          onPress() {},
        },
      ]),
    ];

    const listeners = new Set<() => void>();
    vi.spyOn(pluginRegistry, "getSnapshot").mockImplementation(() => plugins);
    vi.spyOn(pluginRegistry, "subscribe").mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    renderSurface(queryClient, toast, "tree");

    await expect.element(page.getByTestId("changes-options-menu")).toBeVisible();
    await page.getByTestId("changes-options-menu").click();

    const menuContent = page.getByTestId("changes-options-menu-content");
    await expect.element(menuContent).toBeVisible();
    await expect.element(page.getByText("导出补丁")).toBeVisible();
    await expect.element(page.getByText("Broken press")).toBeVisible();
    await expect.element(page.getByText("Broken when")).not.toBeInTheDocument();
    await expect.element(page.getByText("Foreign host item")).not.toBeInTheDocument();

    // Verify plugin items appear behind a separator after built-in items.
    const menuEl = document.querySelector('[data-testid="changes-options-menu-content"]');
    const openTabEl = menuEl?.querySelector('[data-testid="changes-open-tab"]');
    const pluginSeparatorEl = menuEl?.querySelector(
      '[data-testid="changes-menu-plugin-separator"]',
    );
    const pluginItemEl = menuEl?.querySelector(
      '[data-testid="changes-menu-plugin-diff-tools-export-patch"]',
    );
    expect(openTabEl).not.toBeNull();
    expect(pluginSeparatorEl).not.toBeNull();
    expect(pluginItemEl).not.toBeNull();
    expect(
      openTabEl!.compareDocumentPosition(pluginSeparatorEl!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      pluginSeparatorEl!.compareDocumentPosition(pluginItemEl!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(seenWhenContexts[0]).toEqual({
      workspaceId: "ws-1",
      cwd: "/repo",
      comparison: {
        mode: "all",
        base: { kind: "rev", rev: "origin/main" },
        head: { kind: "worktree" },
        mergeBase: true,
      },
    });

    await page.getByText("导出补丁").click();
    expect(pressedContexts).toEqual([
      {
        workspaceId: "ws-1",
        cwd: "/repo",
        comparison: {
          mode: "all",
          base: { kind: "rev", rev: "origin/main" },
          head: { kind: "worktree" },
          mergeBase: true,
        },
      },
    ]);

    // Switch comparison mode to "base" and verify when() hides export-patch while broken-press works & isolates error.
    await act(async () => {
      selectWorkingDiffComparison({
        serverId: "srv-1",
        workspaceId: "ws-1",
        cwd: "/repo",
        comparison: "base",
      });
    });

    await page.getByTestId("changes-options-menu").click();
    await expect.element(page.getByText("导出补丁")).not.toBeInTheDocument();
    await expect.element(page.getByText("Broken press")).toBeVisible();
    await page.getByText("Broken press").click();
    await expect.poll(() => toastErrors).toContain("press boom");

    // Built-in menu still works after plugin error.
    await page.getByTestId("changes-options-menu").click();
    await expect.element(page.getByTestId("changes-open-tab")).toBeVisible();

    // Cleanup / unregister removes plugin items and trailing separator.
    await act(async () => {
      plugins = [];
      for (const listener of listeners) listener();
    });
    await expect.element(page.getByText("Broken press")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("changes-menu-plugin-separator")).not.toBeInTheDocument();
  });

  it("renders behind separator in combined presentation and passes uncommitted comparison endpoints", async () => {
    const queryClient = seedQueryClient();
    const toast: ToastApi = {
      show: () => () => {},
      copied: () => {},
      error: () => {},
    };
    const pressedContexts: PluginChangesMenuContext[] = [];
    const plugin = makePlugin("uncommitted-tools", "srv-1", [
      {
        id: "stage-review",
        title: "Review uncommitted",
        icon: "GitCompare",
        onPress(ctx) {
          pressedContexts.push(ctx);
        },
      },
    ]);
    vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue([plugin]);
    vi.spyOn(pluginRegistry, "subscribe").mockImplementation(() => () => {});

    selectWorkingDiffComparison({
      serverId: "srv-1",
      workspaceId: "ws-1",
      cwd: "/repo",
      comparison: "uncommitted",
    });

    renderSurface(queryClient, toast, "combined");
    await expect.element(page.getByTestId("changes-options-menu")).toBeVisible();
    await page.getByTestId("changes-options-menu").click();

    await expect.element(page.getByText("Review uncommitted")).toBeVisible();
    const menuEl = document.querySelector('[data-testid="changes-options-menu-content"]');
    const wrapEl = menuEl?.querySelector('[data-testid="changes-toggle-wrap-lines"]');
    const sepEl = menuEl?.querySelector('[data-testid="changes-menu-plugin-separator"]');
    const pluginEl = menuEl?.querySelector(
      '[data-testid="changes-menu-plugin-uncommitted-tools-stage-review"]',
    );
    expect(wrapEl).not.toBeNull();
    expect(sepEl).not.toBeNull();
    expect(pluginEl).not.toBeNull();
    expect(wrapEl!.compareDocumentPosition(sepEl!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      sepEl!.compareDocumentPosition(pluginEl!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await page.getByText("Review uncommitted").click();
    expect(pressedContexts).toEqual([
      {
        workspaceId: "ws-1",
        cwd: "/repo",
        comparison: {
          mode: "uncommitted",
          base: { kind: "rev", rev: "HEAD" },
          head: { kind: "worktree" },
          mergeBase: false,
        },
      },
    ]);
  });

  it("omits plugin items when base/all mode has no available comparison base ref", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(checkoutStatusQueryKey("srv-1", "/repo"), {
      requestId: "status-no-base",
      cwd: "/repo",
      isGit: true,
      hasRemote: false,
      currentBranch: "main",
      baseRef: null,
      comparisonBaseRef: null,
      remoteUrl: null,
      error: null,
    });
    const toast: ToastApi = {
      show: () => () => {},
      copied: () => {},
      error: () => {},
    };
    const plugin = makePlugin("no-base-tools", "srv-1", [
      {
        id: "review-all",
        title: "Review all",
        onPress() {},
      },
    ]);
    vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue([plugin]);
    vi.spyOn(pluginRegistry, "subscribe").mockImplementation(() => () => {});

    selectWorkingDiffComparison({
      serverId: "srv-1",
      workspaceId: "ws-1",
      cwd: "/repo",
      comparison: "all",
    });

    renderSurface(queryClient, toast, "tree");
    await expect.element(page.getByTestId("changes-options-menu")).toBeVisible();
    await page.getByTestId("changes-options-menu").click();

    await expect.element(page.getByTestId("changes-open-tab")).toBeVisible();
    await expect.element(page.getByText("Review all")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("changes-menu-plugin-separator")).not.toBeInTheDocument();
  });
});
