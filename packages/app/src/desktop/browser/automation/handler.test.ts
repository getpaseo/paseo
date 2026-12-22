import { beforeEach, describe, expect, test, vi } from "vitest";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { createJSONStorage, type StateStorage } from "zustand/middleware";
import { mountBrowserAutomationHandler, type BrowserAutomationHandlerOptions } from "./handler";
import type { DesktopAutomationExecutionContext, DesktopHostBridge } from "@/desktop/host";
import { useBrowserStore } from "@/desktop/browser/store";
import type { BrowserRoutingMode, BrowserViewport } from "@/desktop/browser/store";
import { useSessionStore } from "@/stores/session-store";
import { findPaneById } from "@/stores/workspace-layout-actions";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

type BrowserAutomationExecuteRequest = Extract<
  SessionOutboundMessage,
  { type: "browser.automation.execute.request" }
>;
type BrowserAutomationExecuteResponse = Extract<
  SessionInboundMessage,
  { type: "browser.automation.execute.response" }
>;
type BrowserAutomationResponsePayload = BrowserAutomationExecuteResponse["payload"];

class FakeStateStorage implements StateStorage {
  private readonly values = new Map<string, string>();

  public getItem = (key: string): string | null => this.values.get(key) ?? null;

  public setItem = (key: string, value: string): void => {
    this.values.set(key, value);
  };

  public removeItem = (key: string): void => {
    this.values.delete(key);
  };

  public clear(): void {
    this.values.clear();
  }
}

class FakeDaemonClient {
  public readonly sentResponses: BrowserAutomationExecuteResponse[] = [];
  private handler: ((request: BrowserAutomationExecuteRequest) => void) | null = null;

  public on(
    type: "browser.automation.execute.request",
    handler: (request: BrowserAutomationExecuteRequest) => void,
  ): () => void {
    expect(type).toBe("browser.automation.execute.request");
    this.handler = handler;
    return () => {
      if (this.handler === handler) {
        this.handler = null;
      }
    };
  }

  public sendBrowserAutomationExecuteResponse(response: BrowserAutomationExecuteResponse): void {
    this.sentResponses.push(response);
  }

  public receive(nextRequest: BrowserAutomationExecuteRequest): void {
    this.handler?.(nextRequest);
  }

  public payloadAt(index: number): BrowserAutomationResponsePayload {
    const response = this.sentResponses[index];
    if (!response) {
      throw new Error(`Missing browser automation response at index ${index}`);
    }
    return response.payload;
  }
}

class FakeBrowserBridge {
  public readonly executedRequests: BrowserAutomationExecuteRequest[] = [];
  public readonly executedContexts: DesktopAutomationExecutionContext[] = [];
  public readonly unregisteredWorkspaceBrowsers: string[] = [];
  public readonly activeWorkspaceBrowsers: Array<{
    browserId: string | null;
    serverId: string;
    workspaceId: string;
  }> = [];
  public response: BrowserAutomationResponsePayload | null = null;
  public thrownError: unknown = null;
  public filterListTabsToLive = false;
  public liveTabIds = new Set<string>();
  public listTabsCalls = 0;
  public failListTabsAfter = -1;

  public executeAutomationCommand = async (
    request: BrowserAutomationExecuteRequest,
    context: DesktopAutomationExecutionContext,
  ): Promise<BrowserAutomationResponsePayload> => {
    this.executedRequests.push(request);
    this.executedContexts.push(context);
    if (this.thrownError) {
      throw this.thrownError;
    }
    if (this.response) {
      return this.response;
    }
    if (this.filterListTabsToLive && request.command.command === "list_tabs") {
      this.listTabsCalls += 1;
      if (this.failListTabsAfter >= 0 && this.listTabsCalls > this.failListTabsAfter) {
        throw new Error("IPC registration poll failed");
      }
      return {
        requestId: request.requestId,
        ok: true,
        result: {
          command: "list_tabs",
          tabs: Object.values(useBrowserStore.getState().browsersById)
            .filter((browser) => this.liveTabIds.has(browser.browserId))
            .map((browser) => ({
              browserId: browser.browserId,
              workspaceId: request.workspaceId ?? "wks_workspace_a",
              url: browser.url,
              title: browser.title,
              isActive: false,
              isLoading: false,
            })),
        },
      };
    }
    if (this.filterListTabsToLive && request.command.command === "evaluate") {
      const browserId = request.command.args.browserId;
      if (!this.liveTabIds.has(browserId)) {
        return {
          requestId: request.requestId,
          ok: false,
          error: {
            code: "browser_tab_not_found",
            message: `No browser tab found for ID: ${browserId}`,
            retryable: false,
          },
        };
      }
      return {
        requestId: request.requestId,
        ok: true,
        result: { command: "evaluate", browserId, resultJson: "1", truncated: false },
      };
    }
    return currentListTabsPayload(request.requestId);
  };

  public unregisterWorkspaceBrowser = async (browserId: string): Promise<void> => {
    this.unregisteredWorkspaceBrowsers.push(browserId);
  };

  public setWorkspaceActiveBrowser = async (input: {
    browserId: string | null;
    serverId: string;
    workspaceId: string;
  }): Promise<void> => {
    this.activeWorkspaceBrowsers.push(input);
  };
}

class FakeResidentBrowser {
  public readonly ensuredWebviews: Array<{
    browserId: string;
    serverId: string;
    workspaceId: string;
    url: string;
    partition?: string;
  }> = [];
  public onEnsure:
    | ((input: {
        browserId: string;
        serverId: string;
        workspaceId: string;
        url: string;
        partition?: string;
      }) => void)
    | null = null;

  public readonly removedWebviews: string[] = [];
  public readonly appliedViewports: Array<{
    browserId: string;
    webview: HTMLElement;
    viewport: BrowserViewport;
  }> = [];
  public onApplyViewport: ((browserId: string) => void) | null = null;
  private readonly existingWebviews = new Map<
    string,
    { webview: HTMLElement; partition: string | null }
  >();
  public ensureReturnsNull = false;

  public ensure = (input: {
    browserId: string;
    serverId: string;
    workspaceId: string;
    url: string;
    partition?: string;
  }): HTMLElement | null => {
    this.ensuredWebviews.push(input);
    this.onEnsure?.(input);
    return this.ensureReturnsNull ? null : ({} as HTMLElement);
  };

  public remove = (browserId: string): void => {
    this.removedWebviews.push(browserId);
  };

  public getExisting = (browserId: string): HTMLElement | null => {
    return this.existingWebviews.get(browserId)?.webview ?? null;
  };

  public getExistingPartition = (webview: HTMLElement): string | null => {
    for (const entry of this.existingWebviews.values()) {
      if (entry.webview === webview) {
        return entry.partition;
      }
    }
    return null;
  };

  public applyViewport = (
    browserId: string,
    webview: HTMLElement,
    viewport: BrowserViewport,
  ): void => {
    this.appliedViewports.push({ browserId, webview, viewport });
    this.onApplyViewport?.(browserId);
  };

  public seedExisting(browserId: string, partition: string | null): HTMLElement {
    const webview = {} as HTMLElement;
    this.existingWebviews.set(browserId, { webview, partition });
    return webview;
  }
}

class BrowserAutomationHandlerHarness {
  public readonly client = new FakeDaemonClient();
  public readonly browser = new FakeBrowserBridge();
  public readonly resident = new FakeResidentBrowser();
  private unsubscribe: (() => void) | null = null;

  public mount(
    input: {
      serverId?: string;
      host?: DesktopHostBridge | null;
      readHostBrowserRouting?: BrowserAutomationHandlerOptions["readHostBrowserRouting"] | null;
      prepareHostBrowserPartition?: BrowserAutomationHandlerOptions["prepareHostBrowserPartition"];
      registrationWaitTimeoutMs?: number;
      registrationPollIntervalMs?: number;
    } = {},
  ): void {
    const readHostBrowserRouting =
      input.readHostBrowserRouting === null
        ? undefined
        : (input.readHostBrowserRouting ?? (() => ({ kind: "local" as const })));
    this.unsubscribe = mountBrowserAutomationHandler({
      client: this.client,
      ...(input.serverId ? { serverId: input.serverId } : {}),
      getHost: () => (input.host === undefined ? { browser: this.browser } : input.host),
      ensureResidentBrowserWebview: this.resident.ensure,
      applyInactiveBrowserWebviewViewport: this.resident.applyViewport,
      getResidentBrowserWebview: this.resident.getExisting,
      getResidentBrowserWebviewPartition: this.resident.getExistingPartition,
      removeResidentBrowserWebview: this.resident.remove,
      ...(readHostBrowserRouting ? { readHostBrowserRouting } : {}),
      ...(input.prepareHostBrowserPartition
        ? { prepareHostBrowserPartition: input.prepareHostBrowserPartition }
        : {}),
      ...(input.registrationWaitTimeoutMs !== undefined
        ? { registrationWaitTimeoutMs: input.registrationWaitTimeoutMs }
        : {}),
      ...(input.registrationPollIntervalMs !== undefined
        ? { registrationPollIntervalMs: input.registrationPollIntervalMs }
        : {}),
    });
  }

  public unmount(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  public receive(request: BrowserAutomationExecuteRequest): void {
    this.client.receive(request);
  }
}

function browserAutomationRequest(input?: {
  workspaceId?: string;
}): BrowserAutomationExecuteRequest {
  const workspaceId = input && "workspaceId" in input ? input.workspaceId : "wks_workspace_a";
  return {
    type: "browser.automation.execute.request",
    requestId: "req-1",
    ...(workspaceId ? { workspaceId } : {}),
    command: { command: "list_tabs", args: {} },
  };
}

function browserNewTabRequest(input?: { url?: string }): BrowserAutomationExecuteRequest {
  return {
    type: "browser.automation.execute.request",
    requestId: "req-new",
    agentId: "agent-1",
    workspaceId: "wks_workspace_a",
    command: {
      command: "new_tab",
      args: { url: input?.url ?? "https://example.com" },
    },
  };
}

function browserEvaluateRequest(
  browserId: string,
  requestId = "req-evaluate",
): BrowserAutomationExecuteRequest {
  return {
    type: "browser.automation.execute.request",
    requestId,
    agentId: "agent-1",
    workspaceId: "wks_workspace_a",
    command: {
      command: "evaluate",
      args: { browserId, function: "() => 1" },
    },
  };
}

function seedSavedBrowserTab(input: {
  browserId: string;
  workspaceId: string;
  url: string;
  title: string;
  profileSlug?: string;
  serverId?: string;
  routingMode?: BrowserRoutingMode;
  viewport?: BrowserViewport;
}): string {
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId: input.serverId ?? "server-1",
    workspaceId: input.workspaceId,
  });
  if (!workspaceKey) {
    throw new Error("Expected workspace key");
  }
  const browsersById = useBrowserStore.getState().browsersById;
  useBrowserStore.setState({
    browsersById: {
      ...browsersById,
      [input.browserId]: {
        profileSlug: input.profileSlug ?? "default",
        browserId: input.browserId,
        url: input.url,
        title: input.title,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        faviconUrl: null,
        lastError: null,
        viewport: input.viewport ?? { mode: "responsive" },
        ...(input.routingMode ? { routingMode: input.routingMode } : {}),
        createdAt: 1,
      },
    },
  });
  useWorkspaceLayoutStore.getState().openTab({
    workspaceKey,
    target: { kind: "browser", browserId: input.browserId },
    intent: "background",
  });
  return input.browserId;
}

function browserResizeRequest(
  browserId: string,
  input: { workspaceId?: string } = {},
): BrowserAutomationExecuteRequest {
  return {
    type: "browser.automation.execute.request",
    requestId: "req-resize",
    agentId: "agent-1",
    workspaceId: input.workspaceId ?? "wks_workspace_a",
    command: {
      command: "resize",
      args: { browserId, width: 1024, height: 768 },
    },
  };
}

function browserCloseTabRequest(browserId: string): BrowserAutomationExecuteRequest {
  return {
    type: "browser.automation.execute.request",
    requestId: "req-close-tab",
    agentId: "agent-1",
    workspaceId: "wks_workspace_a",
    command: {
      command: "close_tab",
      args: { browserId },
    },
  };
}

function emptyListTabsPayload(requestId = "req-new:list_tabs"): BrowserAutomationResponsePayload {
  return {
    requestId,
    ok: true,
    result: {
      command: "list_tabs",
      tabs: [],
    },
  };
}

function currentListTabsPayload(requestId = "req-new:list_tabs"): BrowserAutomationResponsePayload {
  return {
    requestId,
    ok: true,
    result: {
      command: "list_tabs",
      tabs: currentBrowserTabs(),
    },
  };
}

function currentBrowserTabs() {
  return Object.values(useBrowserStore.getState().browsersById).map((browser) => ({
    browserId: browser.browserId,
    workspaceId: "wks_workspace_a",
    url: browser.url,
    title: browser.title,
    isActive: true,
    isLoading: false,
  }));
}

function newTabResultFrom(
  payload: BrowserAutomationResponsePayload,
  expectedUrl = "https://example.com",
) {
  expect(payload).toMatchObject({
    requestId: "req-new",
    ok: true,
    result: { command: "new_tab", workspaceId: "wks_workspace_a", url: expectedUrl },
  });
  if (!payload.ok || payload.result.command !== "new_tab") {
    throw new Error("Expected browser_new_tab success payload");
  }
  return payload.result;
}

function workspaceBrowserTabs(workspaceKey: string, browserId: string) {
  return useWorkspaceLayoutStore
    .getState()
    .getWorkspaceTabs(workspaceKey)
    .filter((tab) => tab.target.kind === "browser" && tab.target.browserId === browserId);
}

function flushAsyncWork(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function waitForRegistrationTimeout(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

const browserAutomationStorage = new FakeStateStorage();
useBrowserStore.persist.setOptions({
  storage: createJSONStorage(() => browserAutomationStorage),
});
useWorkspaceLayoutStore.persist.setOptions({
  storage: createJSONStorage(() => browserAutomationStorage),
});

function deferLayoutHydration(): {
  listenerCount: () => number;
  release: () => void;
  restore: () => void;
} {
  const finishListeners: Array<() => void> = [];
  const hasHydratedSpy = vi
    .spyOn(useWorkspaceLayoutStore.persist, "hasHydrated")
    .mockReturnValue(false);
  const onFinishSpy = vi
    .spyOn(useWorkspaceLayoutStore.persist, "onFinishHydration")
    .mockImplementation((listener) => {
      finishListeners.push(listener as unknown as () => void);
      return () => {};
    });
  return {
    listenerCount: () => finishListeners.length,
    release: () => {
      for (const finish of finishListeners) {
        finish();
      }
    },
    restore: () => {
      hasHydratedSpy.mockRestore();
      onFinishSpy.mockRestore();
    },
  };
}

describe("mountBrowserAutomationHandler", () => {
  beforeEach(async () => {
    await useBrowserStore.persist.rehydrate();
    browserAutomationStorage.clear();
    useBrowserStore.setState({ browsersById: {} });
    useWorkspaceLayoutStore.setState({ layoutByWorkspace: {} });
    useSessionStore.setState({ sessions: {} });
  });

  test("browser_new_tab creates a workspace browser tab without stealing focus", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    });
    if (!workspaceKey) {
      throw new Error("Expected workspace key");
    }
    const previousFocusedTabId = useWorkspaceLayoutStore.getState().openTab({
      workspaceKey: workspaceKey,
      target: { kind: "draft", draftId: "human-draft" },
      intent: "reveal",
    });
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    const result = newTabResultFrom(browser.client.payloadAt(0));
    const openedTabs = workspaceBrowserTabs(workspaceKey, result.browserId);
    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
    expect(openedTabs).toEqual([
      expect.objectContaining({
        target: { kind: "browser", browserId: result.browserId },
      }),
    ]);
    // Workspaces keep a stable hidden explorer companion pane at the root
    // (see "retain workspace explorer pane"), so the root is a group and the
    // draft/browser tabs land in the "main" pane, not at the root directly.
    if (!layout) {
      throw new Error("Expected workspace layout");
    }
    expect(layout.root.kind).toBe("group");
    expect(findPaneById(layout.root, "main")).toEqual(
      expect.objectContaining({ focusedTabId: previousFocusedTabId }),
    );
    expect(openedTabs[0]?.tabId).not.toBe(previousFocusedTabId);
    expect(browser.browser.activeWorkspaceBrowsers).toEqual([]);
    expect(browser.resident.ensuredWebviews).toEqual([
      {
        browserId: result.browserId,
        serverId: "server-1",
        workspaceId: "wks_workspace_a",
        url: "https://example.com",
      },
    ]);
    expect(browser.browser.executedRequests).toEqual([
      {
        type: "browser.automation.execute.request",
        requestId: "req-new:list_tabs",
        agentId: "agent-1",
        workspaceId: "wks_workspace_a",
        command: { command: "list_tabs", args: {} },
      },
    ]);
  });

  test("no-URL agent tab opens blank in the default profile", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });
    browser.receive({
      ...browserNewTabRequest(),
      command: { command: "new_tab", args: {} },
    });
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    expect(browser.resident.ensuredWebviews[0]).toMatchObject({
      url: "about:blank",
    });
    expect(Object.values(useBrowserStore.getState().browsersById)[0]).toMatchObject({
      profileSlug: "default",
    });
  });

  test("browser_new_tab returns a retryable timeout when the resident webview does not register", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.response = emptyListTabsPayload();
    browser.mount({
      serverId: "server-1",
      registrationWaitTimeoutMs: 1,
      registrationPollIntervalMs: 1,
    });

    browser.receive(browserNewTabRequest());
    await waitForRegistrationTimeout();

    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-new",
          ok: false,
          error: {
            code: "browser_timeout",
            message: expect.stringContaining("Timed out waiting for browser tab"),
            retryable: true,
          },
        },
      },
    ]);
    const failedId = browser.resident.ensuredWebviews[0].browserId;
    expect(browser.browser.unregisteredWorkspaceBrowsers).toEqual([failedId]);
    expect(workspaceBrowserTabs("server-1:wks_workspace_a", failedId)).toEqual([]);
    expect(currentBrowserTabs()).toEqual([]);
    expect(browser.resident.ensuredWebviews).toEqual([
      expect.objectContaining({
        workspaceId: "wks_workspace_a",
        url: "https://example.com",
      }),
    ]);
  });

  test("browser_new_tab wraps registration bridge errors in a response", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.thrownError = new Error("IPC registration check failed");
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(currentBrowserTabs()).toEqual([]);
    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-new",
          ok: false,
          error: {
            code: "browser_unknown_error",
            message: "IPC registration check failed",
            retryable: false,
          },
        },
      },
    ]);
  });

  test("browser_resize updates resident webview dimensions", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive(browserResizeRequest(result.browserId));
    await flushAsyncWork();

    expect(browser.client.payloadAt(1)).toEqual({
      requestId: "req-resize",
      ok: true,
      result: {
        command: "resize",
        browserId: result.browserId,
        width: 1024,
        height: 768,
      },
    });
    expect(useBrowserStore.getState().browsersById[result.browserId]?.viewport).toEqual({
      mode: "fixed",
      width: 1024,
      height: 768,
    });
    expect(browser.browser.executedRequests).toHaveLength(1);
  });

  test("browser_resize returns not found for a tab outside the request workspace", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive(browserResizeRequest(result.browserId, { workspaceId: "wks_workspace_b" }));
    await flushAsyncWork();

    expect(browser.client.payloadAt(1)).toEqual({
      requestId: "req-resize",
      ok: false,
      error: {
        code: "browser_tab_not_found",
        message: `No browser tab found for ID: ${result.browserId}`,
        retryable: false,
      },
    });
  });

  test("browser_close_tab removes the workspace tab, browser record, resident webview, and registry entry", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "server-1",
      workspaceId: "wks_workspace_a",
    });
    if (!workspaceKey) {
      throw new Error("Expected workspace key");
    }
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive(browserCloseTabRequest(result.browserId));
    await flushAsyncWork();

    expect(browser.client.payloadAt(1)).toEqual({
      requestId: "req-close-tab",
      ok: true,
      result: { command: "close_tab", browserId: result.browserId },
    });
    expect(workspaceBrowserTabs(workspaceKey, result.browserId)).toEqual([]);
    expect(useBrowserStore.getState().browsersById[result.browserId]).toBeUndefined();
    expect(browser.browser.unregisteredWorkspaceBrowsers).toEqual([result.browserId]);
    expect(currentBrowserTabs()).toEqual([]);
  });

  test("browser_close_tab returns not found after the tab is gone", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive(browserCloseTabRequest(result.browserId));
    await flushAsyncWork();
    browser.receive(browserCloseTabRequest(result.browserId));
    await flushAsyncWork();

    expect(browser.client.payloadAt(2)).toEqual({
      requestId: "req-close-tab",
      ok: false,
      error: {
        code: "browser_tab_not_found",
        message: `No browser tab found for ID: ${result.browserId}`,
        retryable: false,
      },
    });
  });

  test("non-new-tab requests send the desktop bridge response", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.response = {
      requestId: "desktop-req",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    };
    browser.mount({ serverId: "server-1" });
    const request = browserAutomationRequest();

    browser.receive(request);
    await flushAsyncWork();

    expect(browser.browser.executedRequests).toEqual([request]);
    expect(browser.browser.executedContexts).toEqual([{ serverId: "server-1", uploadRoot: null }]);
    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-1",
          ok: true,
          result: { command: "list_tabs", tabs: [] },
        },
      },
    ]);
  });

  test("missing desktop bridge sends browser_unsupported", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1", host: null });

    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-1",
          ok: false,
          error: {
            code: "browser_unsupported",
            message: "Browser automation is not available in this app runtime.",
            retryable: false,
          },
        },
      },
    ]);
  });

  test("typed bridge errors become failure responses", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.thrownError = {
      code: "browser_tab_not_found",
      message: "Browser tab browser-1 was not found.",
      retryable: false,
    };
    browser.mount({ serverId: "server-1" });

    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-1",
          ok: false,
          error: {
            code: "browser_tab_not_found",
            message: "Browser tab browser-1 was not found.",
            retryable: false,
          },
        },
      },
    ]);
  });

  test("unimplemented preload IPC reports browser_unsupported", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.thrownError = new Error(
      'No handler registered for "paseo:browser:execute-automation-command"',
    );
    browser.mount({ serverId: "server-1" });

    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-1",
          ok: false,
          error: {
            code: "browser_unsupported",
            message: "Browser automation is not implemented by this app build yet.",
            retryable: false,
          },
        },
      },
    ]);
  });

  test("unsubscribe stops handling browser automation requests", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.unmount();
    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    expect(browser.browser.executedRequests).toEqual([]);
    expect(browser.client.sentResponses).toEqual([]);
  });

  test("remote agent browser_new_tab prepares the host proxy partition and sets routingMode to host", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    const preparedServers: string[] = [];
    browser.mount({
      serverId: "remote-1",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "supported",
        target: "tcp://10.0.0.5:6767",
      }),
      prepareHostBrowserPartition: async (serverId) => {
        preparedServers.push(serverId);
        return {
          ok: true,
          partition: "persist:paseo-browser-host-0123456789abcdef",
          isRemoteHost: true,
        };
      },
    });

    browser.receive(browserNewTabRequest({ url: "http://localhost:5173" }));
    await flushAsyncWork();

    const result = newTabResultFrom(browser.client.payloadAt(0), "http://localhost:5173");
    expect(preparedServers).toEqual(["remote-1"]);
    expect(useBrowserStore.getState().browsersById[result.browserId]?.routingMode).toBe("host");
    expect(browser.resident.ensuredWebviews).toEqual([
      {
        browserId: result.browserId,
        serverId: "remote-1",
        workspaceId: "wks_workspace_a",
        url: "http://localhost:5173",
        partition: "persist:paseo-browser-host-0123456789abcdef",
      },
    ]);
  });

  test("browser_resize fails closed when workspaceId is omitted", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserNewTabRequest());
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    const result = newTabResultFrom(browser.client.payloadAt(0));

    browser.receive({
      type: "browser.automation.execute.request",
      requestId: "req-resize-no-ws",
      agentId: "agent-1",
      command: {
        command: "resize",
        args: { browserId: result.browserId, width: 800, height: 600 },
      },
    });
    await flushAsyncWork();

    expect(browser.client.payloadAt(1)).toEqual({
      requestId: "req-resize-no-ws",
      ok: false,
      error: {
        code: "browser_denied",
        message: expect.stringMatching(/workspace/i),
        retryable: false,
      },
    });
    expect(useBrowserStore.getState().browsersById[result.browserId]?.viewport).toEqual({
      mode: "responsive",
    });
  });

  test("forwarded commands fail closed when workspaceId is omitted", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({ serverId: "server-1" });

    browser.receive(browserAutomationRequest({ workspaceId: "" }));
    await flushAsyncWork();

    expect(browser.browser.executedRequests).toEqual([]);
    expect(browser.client.payloadAt(0)).toEqual({
      requestId: "req-1",
      ok: false,
      error: {
        code: "browser_denied",
        message: expect.stringMatching(/workspace/i),
        retryable: false,
      },
    });
  });

  test("passes uploadRoot from session-store for local hosts and null for remote hosts", async () => {
    const store = useSessionStore.getState();
    store.initializeSession("local-1", null);
    store.mergeWorkspaces("local-1", [
      {
        id: "wks_workspace_a",
        projectId: "proj-1",
        projectDisplayName: "Project",
        projectRootPath: "/Users/dev/project",
        workspaceDirectory: "/Users/dev/project",
        projectKind: "git",
        workspaceKind: "directory",
        name: "Project",
        title: "Project",
        status: "done",
        statusEnteredAt: null,
        createdAt: null,
        lastUserMessageAt: null,
        archivingAt: null,
        diffStat: null,
        scripts: [],
      },
    ]);
    store.initializeSession("remote-1", null);
    store.mergeWorkspaces("remote-1", [
      {
        id: "wks_workspace_a",
        projectId: "proj-2",
        projectDisplayName: "Remote Project",
        projectRootPath: "/home/remote/project",
        workspaceDirectory: "/home/remote/project",
        projectKind: "git",
        workspaceKind: "directory",
        name: "Remote Project",
        title: "Remote Project",
        status: "done",
        statusEnteredAt: null,
        createdAt: null,
        lastUserMessageAt: null,
        archivingAt: null,
        diffStat: null,
        scripts: [],
      },
    ]);

    const uploadRequest: BrowserAutomationExecuteRequest = {
      type: "browser.automation.execute.request",
      requestId: "req-upload",
      workspaceId: "wks_workspace_a",
      cwd: "/Users/dev/project",
      command: {
        command: "upload",
        args: {
          browserId: "11111111-1111-4111-8111-111111111111",
          ref: "@e1",
          filePaths: ["a.txt"],
        },
      },
    };

    const localHarness = new BrowserAutomationHandlerHarness();
    localHarness.mount({
      serverId: "local-1",
      readHostBrowserRouting: () => ({ kind: "local" }),
    });
    localHarness.receive(uploadRequest);
    await flushAsyncWork();
    expect(localHarness.browser.executedContexts).toEqual([
      { serverId: "local-1", uploadRoot: "/Users/dev/project" },
    ]);

    const remoteHarness = new BrowserAutomationHandlerHarness();
    remoteHarness.mount({
      serverId: "remote-1",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "supported",
        target: "tcp://10.0.0.5:6767",
      }),
    });
    remoteHarness.receive(uploadRequest);
    await flushAsyncWork();
    expect(remoteHarness.browser.executedContexts).toEqual([
      { serverId: "remote-1", uploadRoot: null },
    ]);
  });

  test("browser_new_tab on an unhydrated host fails closed without opening a local webview", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({
      serverId: "unhydrated-host-id",
      readHostBrowserRouting: null,
    });

    browser.receive(browserNewTabRequest({ url: "http://localhost:5173" }));
    await flushAsyncWork();

    expect(browser.resident.ensuredWebviews).toEqual([]);
    expect(browser.client.payloadAt(0)).toMatchObject({
      requestId: "req-new",
      ok: false,
      error: {
        code: "browser_unsupported",
      },
    });
  });

  test("remote agent browser_new_tab fails closed without creating a webview when host proxy cannot prepare", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.mount({
      serverId: "remote-old",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "daemon_update_required",
      }),
      prepareHostBrowserPartition: async () => ({
        ok: false,
        reason: "daemon_update_required",
        message: "Update this host daemon to browse through the host proxy.",
      }),
    });

    browser.receive(browserNewTabRequest({ url: "http://localhost:5173" }));
    await flushAsyncWork();

    expect(browser.resident.ensuredWebviews).toEqual([]);
    expect(browser.client.payloadAt(0)).toEqual({
      requestId: "req-new",
      ok: false,
      error: {
        code: "browser_unsupported",
        message: "Update this host daemon to browse through the host proxy.",
        retryable: false,
      },
    });
  });

  test("list_tabs waits for workspace layout hydration before reading saved tabs", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111101",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    const gate = deferLayoutHydration();
    browser.mount({ serverId: "server-1" });
    try {
      browser.receive(browserAutomationRequest());
      await flushAsyncWork();
      expect(browser.client.sentResponses).toEqual([]);
      expect(gate.listenerCount()).toBe(1);
      gate.release();
      await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    } finally {
      gate.restore();
    }
    const payload = browser.client.payloadAt(0);
    if (!payload.ok || payload.result.command !== "list_tabs") {
      throw new Error("Expected list_tabs success payload");
    }
    expect(payload.result.tabs.map((tab) => tab.browserId)).toEqual([browserId]);
  });

  test("list_tabs lists a restored browser tab that has not loaded yet", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111102",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    browser.mount({ serverId: "server-1" });

    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-1",
          ok: true,
          result: {
            command: "list_tabs",
            tabs: [
              {
                browserId,
                workspaceId: "wks_workspace_a",
                url: "https://saved.test/",
                title: "Saved page",
                isActive: false,
                isLoading: false,
              },
            ],
          },
        },
      },
    ]);
    expect(browser.resident.ensuredWebviews).toEqual([]);
  });

  test("list_tabs omits live duplicates and tabs from other workspaces", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const liveBrowserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111103",
      workspaceId: "wks_workspace_a",
      url: "https://live.test/",
      title: "Live page",
    });
    seedSavedBrowserTab({
      browserId: "22222222-2222-4222-8222-222222222203",
      workspaceId: "wks_workspace_b",
      url: "https://other.test/",
      title: "Other workspace page",
    });
    browser.browser.liveTabIds.add(liveBrowserId);
    browser.mount({ serverId: "server-1" });

    browser.receive(browserAutomationRequest());
    await flushAsyncWork();

    const payload = browser.client.payloadAt(0);
    if (!payload.ok || payload.result.command !== "list_tabs") {
      throw new Error("Expected list_tabs success payload");
    }
    expect(payload.result.tabs.map((tab) => tab.browserId)).toEqual([liveBrowserId]);
  });

  test("a tab-scoped command loads a restored browser tab before forwarding", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111104",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    browser.resident.onEnsure = (input) => {
      browser.browser.liveTabIds.add(input.browserId);
    };
    browser.mount({ serverId: "server-1" });

    browser.receive(browserEvaluateRequest(browserId));
    await flushAsyncWork();

    expect(browser.resident.ensuredWebviews).toEqual([
      {
        browserId,
        serverId: "server-1",
        workspaceId: "wks_workspace_a",
        url: "https://saved.test/",
        partition: "persist:paseo-browser",
      },
    ]);
    expect(browser.browser.executedRequests.map((request) => request.command.command)).toEqual([
      "list_tabs",
      "list_tabs",
      "evaluate",
    ]);
    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-evaluate",
          ok: true,
          result: { command: "evaluate", browserId, resultJson: "1", truncated: false },
        },
      },
    ]);
  });

  test("a tab-scoped command leaves an already mounted restored browser tab mounted", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111105",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    browser.browser.liveTabIds.add(browserId);
    browser.mount({ serverId: "server-1" });

    browser.receive(browserEvaluateRequest(browserId));
    await flushAsyncWork();

    expect(browser.resident.ensuredWebviews).toEqual([]);
    expect(browser.browser.executedRequests.map((request) => request.command.command)).toEqual([
      "list_tabs",
      "evaluate",
    ]);
    expect(browser.client.payloadAt(0)).toMatchObject({ requestId: "req-evaluate", ok: true });
  });

  test("a restored browser tab that does not register returns a retryable timeout", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111106",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    browser.mount({
      serverId: "server-1",
      registrationWaitTimeoutMs: 20,
      registrationPollIntervalMs: 2,
    });

    browser.receive(browserEvaluateRequest(browserId));
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(browser.resident.ensuredWebviews).toEqual([
      {
        browserId,
        serverId: "server-1",
        workspaceId: "wks_workspace_a",
        url: "https://saved.test/",
        partition: "persist:paseo-browser",
      },
    ]);
    expect(browser.resident.removedWebviews).toEqual([browserId]);
    expect(browser.client.sentResponses).toEqual([
      {
        type: "browser.automation.execute.response",
        payload: {
          requestId: "req-evaluate",
          ok: false,
          error: {
            code: "browser_timeout",
            message: `Timed out waiting for browser tab ${browserId} to load in the browser automation host. Retry the request.`,
            retryable: true,
          },
        },
      },
    ]);
  });

  test("a restored browser tab that times out can be retried", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111107",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    let registerOnEnsure = false;
    browser.resident.onEnsure = (input) => {
      if (registerOnEnsure) {
        browser.browser.liveTabIds.add(input.browserId);
      }
    };
    browser.mount({
      serverId: "server-1",
      registrationWaitTimeoutMs: 20,
      registrationPollIntervalMs: 2,
    });

    browser.receive(browserEvaluateRequest(browserId, "req-evaluate-timeout"));
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));
    expect(browser.client.payloadAt(0)).toMatchObject({
      ok: false,
      error: { code: "browser_timeout", retryable: true },
    });
    expect(browser.resident.removedWebviews).toEqual([browserId]);

    registerOnEnsure = true;
    browser.receive(browserEvaluateRequest(browserId, "req-evaluate-retry"));
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(2));

    expect(browser.resident.ensuredWebviews).toHaveLength(2);
    expect(browser.resident.removedWebviews).toEqual([browserId]);
    expect(browser.client.payloadAt(1)).toMatchObject({
      requestId: "req-evaluate-retry",
      ok: true,
    });
  });

  test("concurrent commands share one restored tab registration wait", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111108",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    browser.mount({
      serverId: "server-1",
      registrationWaitTimeoutMs: 2_000,
      registrationPollIntervalMs: 5,
    });

    browser.receive(browserEvaluateRequest(browserId, "req-concurrent-1"));
    browser.receive(browserEvaluateRequest(browserId, "req-concurrent-2"));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(browser.resident.ensuredWebviews).toHaveLength(1);
    expect(browser.client.sentResponses).toEqual([]);

    browser.browser.liveTabIds.add(browserId);
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(2));

    expect(browser.resident.ensuredWebviews).toHaveLength(1);
    expect(browser.resident.removedWebviews).toEqual([]);
    expect(browser.client.payloadAt(0)).toMatchObject({ ok: true });
    expect(browser.client.payloadAt(1)).toMatchObject({ ok: true });
  });

  test("a registration poll bridge error returns a failure response", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    browser.browser.failListTabsAfter = 1;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111109",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    browser.mount({ serverId: "server-1" });

    browser.receive(browserEvaluateRequest(browserId));
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(browser.resident.ensuredWebviews).toHaveLength(1);
    expect(browser.resident.removedWebviews).toEqual([browserId]);
    expect(browser.client.payloadAt(0)).toEqual({
      requestId: "req-evaluate",
      ok: false,
      error: {
        code: "browser_unknown_error",
        message: "IPC registration poll failed",
        retryable: false,
      },
    });
  });

  test("remote host named profile loads the restored tab in its own partition", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111110",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
      profileSlug: "work",
      serverId: "remote-1",
    });
    const preparedCalls: Array<{ serverId: string; profileSlug: string | undefined }> = [];
    browser.resident.onEnsure = (input) => {
      browser.browser.liveTabIds.add(input.browserId);
    };
    browser.mount({
      serverId: "remote-1",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "supported",
        target: "tcp://10.0.0.5:6767",
      }),
      prepareHostBrowserPartition: async (serverId, options) => {
        preparedCalls.push({ serverId, profileSlug: options?.profileSlug });
        return {
          ok: true,
          partition: "persist:paseo-browser-host-0123456789abcdef-profile-work",
          isRemoteHost: true,
        };
      },
    });

    browser.receive(browserEvaluateRequest(browserId));
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(preparedCalls).toEqual([{ serverId: "remote-1", profileSlug: "work" }]);
    expect(browser.resident.ensuredWebviews).toEqual([
      {
        browserId,
        serverId: "remote-1",
        workspaceId: "wks_workspace_a",
        url: "https://saved.test/",
        partition: "persist:paseo-browser-host-0123456789abcdef-profile-work",
      },
    ]);
    expect(browser.client.payloadAt(0)).toMatchObject({
      requestId: "req-evaluate",
      ok: true,
    });
  });

  test("remote host saved tab with a local routing override loads in the local partition", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
      profileSlug: "work",
      serverId: "remote-1",
      routingMode: "local",
    });
    const preparedCalls: string[] = [];
    browser.resident.onEnsure = (input) => {
      browser.browser.liveTabIds.add(input.browserId);
    };
    browser.mount({
      serverId: "remote-1",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "supported",
        target: "tcp://10.0.0.5:6767",
      }),
      prepareHostBrowserPartition: async (serverId) => {
        preparedCalls.push(serverId);
        return {
          ok: true,
          partition: "persist:paseo-browser-host-0123456789abcdef-profile-work",
          isRemoteHost: true,
        };
      },
    });

    browser.receive(browserEvaluateRequest(browserId));
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(preparedCalls).toEqual([]);
    expect(browser.resident.ensuredWebviews).toEqual([
      {
        browserId,
        serverId: "remote-1",
        workspaceId: "wks_workspace_a",
        url: "https://saved.test/",
        partition: "persist:paseo-profile-work",
      },
    ]);
    expect(browser.client.payloadAt(0)).toMatchObject({
      requestId: "req-evaluate",
      ok: true,
    });
  });

  test("a restored tab keeps its fixed viewport before the first command", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111112",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
      viewport: { mode: "fixed", width: 390, height: 844 },
    });
    browser.resident.onEnsure = (input) => {
      browser.browser.liveTabIds.add(input.browserId);
    };
    let commandsWhenViewportApplied: string[] = [];
    browser.resident.onApplyViewport = () => {
      commandsWhenViewportApplied = browser.browser.executedRequests.map(
        (request) => request.command.command,
      );
    };
    browser.mount({ serverId: "server-1" });

    browser.receive(browserEvaluateRequest(browserId));
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(browser.resident.appliedViewports).toHaveLength(1);
    expect(browser.resident.appliedViewports[0]).toMatchObject({
      browserId,
      viewport: { mode: "fixed", width: 390, height: 844 },
    });
    expect(commandsWhenViewportApplied).toEqual(["list_tabs"]);
    expect(browser.browser.executedRequests.map((request) => request.command.command)).toEqual([
      "list_tabs",
      "list_tabs",
      "evaluate",
    ]);
  });

  test("a responsive restored tab does not apply a fixed viewport", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111113",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    browser.resident.onEnsure = (input) => {
      browser.browser.liveTabIds.add(input.browserId);
    };
    browser.mount({ serverId: "server-1" });

    browser.receive(browserEvaluateRequest(browserId));
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(browser.resident.appliedViewports).toEqual([]);
    expect(browser.client.payloadAt(0)).toMatchObject({
      requestId: "req-evaluate",
      ok: true,
    });
  });

  test("a waiting restored tab with an existing resident webview is not re-parked", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111114",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    browser.resident.seedExisting(browserId, "persist:paseo-browser");
    browser.mount({
      serverId: "server-1",
      registrationWaitTimeoutMs: 2_000,
      registrationPollIntervalMs: 5,
    });

    browser.receive(browserEvaluateRequest(browserId));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(browser.resident.ensuredWebviews).toEqual([]);
    expect(browser.resident.removedWebviews).toEqual([]);
    expect(browser.client.sentResponses).toEqual([]);

    browser.browser.liveTabIds.add(browserId);
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(browser.resident.ensuredWebviews).toEqual([]);
    expect(browser.resident.removedWebviews).toEqual([]);
    expect(browser.client.payloadAt(0)).toMatchObject({
      requestId: "req-evaluate",
      ok: true,
    });
  });

  test("a waiting restored tab with an existing resident webview is not removed on timeout", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111115",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
    });
    browser.resident.seedExisting(browserId, "persist:paseo-browser");
    browser.mount({
      serverId: "server-1",
      registrationWaitTimeoutMs: 20,
      registrationPollIntervalMs: 2,
    });

    browser.receive(browserEvaluateRequest(browserId));
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(browser.resident.ensuredWebviews).toEqual([]);
    expect(browser.resident.removedWebviews).toEqual([]);
    expect(browser.client.payloadAt(0)).toEqual({
      requestId: "req-evaluate",
      ok: false,
      error: {
        code: "browser_timeout",
        message: `Timed out waiting for browser tab ${browserId} to load in the browser automation host. Retry the request.`,
        retryable: true,
      },
    });
  });

  test("a saved tab closed while its host partition is prepared is not reloaded", async () => {
    const browser = new BrowserAutomationHandlerHarness();
    browser.browser.filterListTabsToLive = true;
    const browserId = seedSavedBrowserTab({
      browserId: "11111111-1111-4111-8111-111111111116",
      workspaceId: "wks_workspace_a",
      url: "https://saved.test/",
      title: "Saved page",
      profileSlug: "work",
      serverId: "remote-1",
    });
    const workspaceKey = buildWorkspaceTabPersistenceKey({
      serverId: "remote-1",
      workspaceId: "wks_workspace_a",
    });
    if (!workspaceKey) {
      throw new Error("Expected workspace key");
    }
    const savedTab = workspaceBrowserTabs(workspaceKey, browserId)[0];
    if (!savedTab) {
      throw new Error("Expected saved browser tab");
    }
    const prepareGate = createDeferred();
    let prepareCalls = 0;
    browser.mount({
      serverId: "remote-1",
      readHostBrowserRouting: () => ({
        kind: "remote",
        support: "supported",
        target: "tcp://10.0.0.5:6767",
      }),
      prepareHostBrowserPartition: async () => {
        prepareCalls += 1;
        await prepareGate.promise;
        return {
          ok: true,
          partition: "persist:paseo-browser-host-0123456789abcdef-profile-work",
          isRemoteHost: true,
        };
      },
      registrationWaitTimeoutMs: 20,
      registrationPollIntervalMs: 2,
    });

    browser.receive(browserEvaluateRequest(browserId));
    await flushAsyncWork();
    expect(prepareCalls).toBe(1);
    expect(browser.browser.executedRequests.map((request) => request.command.command)).toEqual([
      "list_tabs",
    ]);

    useWorkspaceLayoutStore.getState().closeTab(workspaceKey, savedTab.tabId);
    useBrowserStore.getState().removeBrowser(browserId);
    prepareGate.resolve();
    await vi.waitFor(() => expect(browser.client.sentResponses).toHaveLength(1));

    expect(browser.resident.ensuredWebviews).toEqual([]);
    expect(browser.resident.removedWebviews).toEqual([]);
    expect(browser.browser.executedRequests.map((request) => request.command.command)).toEqual([
      "list_tabs",
    ]);
    expect(browser.client.payloadAt(0)).toEqual({
      requestId: "req-evaluate",
      ok: false,
      error: {
        code: "browser_tab_not_found",
        message: `No browser tab found for ID: ${browserId}`,
        retryable: false,
      },
    });
  });
});
