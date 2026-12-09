import { describe, expect, it } from "vitest";
import type { WorkspaceLayout } from "@/stores/workspace-layout-store";
import {
  createDefaultLayout,
  createWorkspaceLayoutStore,
  DEFAULT_PANE_ID,
  findPaneById,
} from "@/stores/workspace-layout-store";
import { FOCUSED_PANE_PLACEMENT, openTabInLayoutFocused } from "@/stores/workspace-layout-actions";
import {
  buildBrowserNewTabOpenInput,
  resolveBrowserNewTabRequest,
  type ResolvedBrowserNewTabRequest,
} from ".";

function createTestLayoutStore() {
  return createWorkspaceLayoutStore(undefined, {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  });
}

function createLayoutWithBrowser(browserId: string): {
  layout: WorkspaceLayout;
  tabId: string;
} {
  const result = openTabInLayoutFocused({
    layout: createDefaultLayout(),
    target: { kind: "browser", browserId },
    now: 1,
    placement: FOCUSED_PANE_PLACEMENT,
    explorerSidebarPaneId: null,
  })!;
  return { layout: result.layout, tabId: result.tabId };
}

describe("browser new-tab requests", () => {
  it("accepts desktop requests from browser tabs in the current workspace with source tab and pane", () => {
    const { layout, tabId } = createLayoutWithBrowser("browser-1");
    const request = resolveBrowserNewTabRequest({
      payload: {
        sourceBrowserId: "browser-1",
        url: "https://example.com/target",
      },
      workspaceLayout: layout,
    });

    expect(request).toEqual<ResolvedBrowserNewTabRequest>({
      sourceBrowserId: "browser-1",
      url: "https://example.com/target",
      sourceTabId: tabId,
      sourcePaneId: DEFAULT_PANE_ID,
    });
  });

  it("ignores desktop requests from another workspace", () => {
    const { layout } = createLayoutWithBrowser("browser-1");
    const request = resolveBrowserNewTabRequest({
      payload: {
        sourceBrowserId: "browser-from-other-workspace",
        url: "https://example.com/target",
      },
      workspaceLayout: layout,
    });

    expect(request).toBeNull();
  });

  it("rejects unsupported desktop request URLs", () => {
    const { layout } = createLayoutWithBrowser("browser-1");
    const request = resolveBrowserNewTabRequest({
      payload: {
        sourceBrowserId: "browser-1",
        url: "file:///etc/passwd",
      },
      workspaceLayout: layout,
    });

    expect(request).toBeNull();
  });

  it("inserts a child browser tab right after its source browser tab and returns to it on close", () => {
    const layoutStore = createTestLayoutStore();
    const store = layoutStore.getState();
    const workspaceKey = "srv_1:ws_1";

    const agent1TabId = store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    })!;
    const browser1TabId = store.openTab({
      workspaceKey,
      target: { kind: "browser", browserId: "browser-1" },
      intent: "reveal",
    })!;
    const agent2TabId = store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-2" },
      intent: "reveal",
    })!;
    store.focusTab(workspaceKey, browser1TabId);

    const request = resolveBrowserNewTabRequest({
      payload: {
        sourceBrowserId: "browser-1",
        url: "https://example.com/child",
      },
      workspaceLayout: layoutStore.getState().layoutByWorkspace[workspaceKey],
    });
    expect(request).not.toBeNull();

    const browser2TabId = store.openTab(
      buildBrowserNewTabOpenInput({
        workspaceKey,
        browserId: "browser-2",
        request: request!,
      }),
    )!;

    const afterOpen = layoutStore.getState().layoutByWorkspace[workspaceKey]!;
    const paneAfterOpen = findPaneById(afterOpen.root, DEFAULT_PANE_ID)!;
    expect(paneAfterOpen.tabIds).toEqual([agent1TabId, browser1TabId, browser2TabId, agent2TabId]);
    expect(paneAfterOpen.focusedTabId).toBe(browser2TabId);

    store.closeTab(workspaceKey, browser2TabId);

    const afterClose = layoutStore.getState().layoutByWorkspace[workspaceKey]!;
    const paneAfterClose = findPaneById(afterClose.root, DEFAULT_PANE_ID)!;
    expect(paneAfterClose.tabIds).toEqual([agent1TabId, browser1TabId, agent2TabId]);
    expect(paneAfterClose.focusedTabId).toBe(browser1TabId);
  });

  it("opens in the source browser pane right after the source tab even when another split pane is focused", () => {
    const layoutStore = createTestLayoutStore();
    const store = layoutStore.getState();
    const workspaceKey = "srv_1:ws_split";

    const agent1TabId = store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-1" },
      intent: "reveal",
    })!;
    const sidePaneId = store.ensureSidePane(workspaceKey, { focus: true })!;
    const browser1TabId = store.openTab({
      workspaceKey,
      target: { kind: "browser", browserId: "browser-1" },
      intent: "reveal",
      placement: { mode: "pane", paneId: sidePaneId },
    })!;
    const agent2TabId = store.openTab({
      workspaceKey,
      target: { kind: "agent", agentId: "agent-2" },
      intent: "reveal",
      placement: { mode: "pane", paneId: sidePaneId },
    })!;
    store.focusTab(workspaceKey, browser1TabId);
    // Move focus back to the main pane while the link opens from the side-pane browser.
    store.focusTab(workspaceKey, agent1TabId);

    const request = resolveBrowserNewTabRequest({
      payload: {
        sourceBrowserId: "browser-1",
        url: "https://example.com/side-child",
      },
      workspaceLayout: layoutStore.getState().layoutByWorkspace[workspaceKey],
    });
    expect(request).toEqual<ResolvedBrowserNewTabRequest>({
      sourceBrowserId: "browser-1",
      url: "https://example.com/side-child",
      sourceTabId: browser1TabId,
      sourcePaneId: sidePaneId,
    });

    const browser2TabId = store.openTab(
      buildBrowserNewTabOpenInput({
        workspaceKey,
        browserId: "browser-2",
        request: request!,
      }),
    )!;

    const afterOpen = layoutStore.getState().layoutByWorkspace[workspaceKey]!;
    expect(findPaneById(afterOpen.root, DEFAULT_PANE_ID)!.tabIds).toEqual([agent1TabId]);
    expect(findPaneById(afterOpen.root, sidePaneId)!.tabIds).toEqual([
      browser1TabId,
      browser2TabId,
      agent2TabId,
    ]);
    expect(afterOpen.focusedPaneId).toBe(sidePaneId);
    expect(findPaneById(afterOpen.root, sidePaneId)!.focusedTabId).toBe(browser2TabId);

    store.closeTab(workspaceKey, browser2TabId);

    const afterClose = layoutStore.getState().layoutByWorkspace[workspaceKey]!;
    expect(findPaneById(afterClose.root, sidePaneId)!.focusedTabId).toBe(browser1TabId);
  });

  it("falls back to focused pane placement when no source browser tab is provided", () => {
    expect(
      buildBrowserNewTabOpenInput({
        workspaceKey: "srv_1:ws_1",
        browserId: "browser-1",
      }),
    ).toEqual({
      workspaceKey: "srv_1:ws_1",
      target: { kind: "browser", browserId: "browser-1" },
      intent: "reveal",
      placement: FOCUSED_PANE_PLACEMENT,
      insertionPosition: undefined,
      parentTabId: undefined,
    });
  });
});
