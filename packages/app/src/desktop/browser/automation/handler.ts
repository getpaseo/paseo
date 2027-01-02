import { BROWSER_AUTOMATION_COMMAND_NAMES } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  getDesktopHost,
  type DesktopAutomationExecutionContext,
  type DesktopHostBridge,
} from "@/desktop/host";
import {
  applyInactiveBrowserWebviewViewport as applyInactiveBrowserWebviewViewportDefault,
  ensureResidentBrowserWebview as ensureResidentBrowserWebviewDefault,
  getResidentBrowserWebview as getResidentBrowserWebviewDefault,
  getResidentBrowserWebviewPartition as getResidentBrowserWebviewPartitionDefault,
  waitForGuestViewport,
  removeResidentBrowserWebview as removeResidentBrowserWebviewDefault,
  resizeResidentBrowserWebview,
} from "@/desktop/browser/resident-webviews";
import { getBrowserProfilePartition } from "@/desktop/browser/profiles";
import {
  installBrowserProxyRendererBridge,
  prepareHostBrowserPartition as prepareHostBrowserPartitionDefault,
  readHostBrowserRouting as readHostBrowserRoutingDefault,
} from "@/desktop/browser/proxy";
import { installBrowserFocusGuardBridge } from "./focus-guard";
import {
  createFixedBrowserViewport,
  createWorkspaceBrowser,
  getBrowserRecord,
  resolveBrowserRoutingMode,
  type BrowserRoutingMode,
  type BrowserViewport,
  useBrowserStore,
  waitForBrowserHydration,
} from "@/desktop/browser/store";
import { useSessionStore } from "@/stores/session-store";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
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
type BrowserAutomationFailurePayload = Extract<BrowserAutomationResponsePayload, { ok: false }>;
type BrowserAutomationErrorCode = BrowserAutomationFailurePayload["error"]["code"];
type BrowserHostRegistration = Parameters<DaemonClient["registerBrowserHost"]>[0];

interface BrowserAutomationClient {
  on(
    type: "browser.automation.execute.request",
    handler: (message: BrowserAutomationExecuteRequest) => void,
  ): () => void;
  sendBrowserAutomationExecuteResponse(response: BrowserAutomationExecuteResponse): void;
}

export interface BrowserAutomationHandlerOptions {
  client: BrowserAutomationClient;
  serverId?: string;
  getHost?: () => DesktopHostBridge | null;
  ensureResidentBrowserWebview?: typeof ensureResidentBrowserWebviewDefault;
  applyInactiveBrowserWebviewViewport?: typeof applyInactiveBrowserWebviewViewportDefault;
  getResidentBrowserWebview?: typeof getResidentBrowserWebviewDefault;
  getResidentBrowserWebviewPartition?: typeof getResidentBrowserWebviewPartitionDefault;
  removeResidentBrowserWebview?: typeof removeResidentBrowserWebviewDefault;
  readHostBrowserRouting?: typeof readHostBrowserRoutingDefault;
  prepareHostBrowserPartition?: typeof prepareHostBrowserPartitionDefault;
  registrationWaitTimeoutMs?: number;
  registrationPollIntervalMs?: number;
}

export function mountBrowserAutomationHandler(
  options: BrowserAutomationHandlerOptions,
): () => void {
  installBrowserProxyRendererBridge();
  installBrowserFocusGuardBridge();
  const getHost = options.getHost ?? getDesktopHost;
  const unsubscribe = options.client.on("browser.automation.execute.request", (request) => {
    void handleBrowserAutomationRequest({
      client: options.client,
      getHost,
      request,
      serverId: options.serverId,
      ensureResidentBrowserWebview:
        options.ensureResidentBrowserWebview ?? ensureResidentBrowserWebviewDefault,
      applyInactiveBrowserWebviewViewport:
        options.applyInactiveBrowserWebviewViewport ?? applyInactiveBrowserWebviewViewportDefault,
      getResidentBrowserWebview:
        options.getResidentBrowserWebview ?? getResidentBrowserWebviewDefault,
      getResidentBrowserWebviewPartition:
        options.getResidentBrowserWebviewPartition ?? getResidentBrowserWebviewPartitionDefault,
      removeResidentBrowserWebview:
        options.removeResidentBrowserWebview ?? removeResidentBrowserWebviewDefault,
      readHostBrowserRouting: options.readHostBrowserRouting ?? readHostBrowserRoutingDefault,
      prepareHostBrowserPartition:
        options.prepareHostBrowserPartition ?? prepareHostBrowserPartitionDefault,
      ...(options.registrationWaitTimeoutMs !== undefined
        ? { registrationWaitTimeoutMs: options.registrationWaitTimeoutMs }
        : {}),
      ...(options.registrationPollIntervalMs !== undefined
        ? { registrationPollIntervalMs: options.registrationPollIntervalMs }
        : {}),
    });
  });
  return () => {
    unsubscribe();
  };
}

export function getDesktopBrowserHostRegistration(): BrowserHostRegistration | null {
  const desktop = getDesktopHost();
  if (typeof desktop?.browser?.executeAutomationCommand !== "function") return null;

  return {
    hostKind: "desktop app",
    label: desktop.browserHostLabel,
    instanceId: desktop.browserHostInstanceId,
    supportedCommands: [...BROWSER_AUTOMATION_COMMAND_NAMES],
  };
}

export function mountBrowserAutomationDaemonClientHandler(
  client: DaemonClient,
  registration: BrowserHostRegistration,
  options?: { serverId?: string },
): () => void {
  const observation = client.registerBrowserHost(registration);
  const unmount = mountBrowserAutomationHandler({
    client: {
      on: (_type, handler) =>
        observation.subscribe({
          snapshot: () => {},
          update: (message) => {
            if (message.type === "browser.automation.execute.request") handler(message);
          },
        }),
      sendBrowserAutomationExecuteResponse: (response) =>
        client.sendBrowserAutomationExecuteResponse(response),
    },
    ...(options?.serverId ? { serverId: options.serverId } : {}),
  });
  return () => {
    unmount();
    void observation
      .release()
      .catch((error) => console.warn("Failed to release browser host", error));
  };
}

async function handleBrowserAutomationRequest(params: {
  client: BrowserAutomationHandlerOptions["client"];
  getHost: () => DesktopHostBridge | null;
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
  ensureResidentBrowserWebview: typeof ensureResidentBrowserWebviewDefault;
  applyInactiveBrowserWebviewViewport: typeof applyInactiveBrowserWebviewViewportDefault;
  getResidentBrowserWebview: typeof getResidentBrowserWebviewDefault;
  getResidentBrowserWebviewPartition: typeof getResidentBrowserWebviewPartitionDefault;
  removeResidentBrowserWebview: typeof removeResidentBrowserWebviewDefault;
  readHostBrowserRouting: typeof readHostBrowserRoutingDefault;
  prepareHostBrowserPartition: typeof prepareHostBrowserPartitionDefault;
  registrationWaitTimeoutMs?: number;
  registrationPollIntervalMs?: number;
}): Promise<void> {
  const {
    client,
    getHost,
    request,
    serverId,
    ensureResidentBrowserWebview,
    applyInactiveBrowserWebviewViewport,
    getResidentBrowserWebview,
    getResidentBrowserWebviewPartition,
    removeResidentBrowserWebview,
    readHostBrowserRouting,
    prepareHostBrowserPartition,
    registrationWaitTimeoutMs,
    registrationPollIntervalMs,
  } = params;
  const browserHost = getHost()?.browser;
  const executeAutomationCommand = browserHost?.executeAutomationCommand;

  if (request.command.command === "new_tab") {
    try {
      client.sendBrowserAutomationExecuteResponse({
        type: "browser.automation.execute.response",
        payload: await openBrowserTabForRequest({
          request,
          serverId,
          browserHost,
          ensureResidentBrowserWebview,
          readHostBrowserRouting,
          prepareHostBrowserPartition,
          ...(registrationWaitTimeoutMs !== undefined ? { registrationWaitTimeoutMs } : {}),
          ...(registrationPollIntervalMs !== undefined ? { registrationPollIntervalMs } : {}),
        }),
      });
    } catch (error) {
      client.sendBrowserAutomationExecuteResponse({
        type: "browser.automation.execute.response",
        payload: normalizeThrownBridgeError(request.requestId, error),
      });
    }
    return;
  }

  if (request.command.command === "resize") {
    client.sendBrowserAutomationExecuteResponse({
      type: "browser.automation.execute.response",
      payload: await resizeBrowserTabForRequest({ request, serverId }).catch((error) =>
        normalizeThrownBridgeError(request.requestId, error),
      ),
    });
    return;
  }

  if (request.command.command === "close_tab") {
    try {
      client.sendBrowserAutomationExecuteResponse({
        type: "browser.automation.execute.response",
        payload: await closeBrowserTabForRequest({
          request,
          serverId,
          browserHost,
        }),
      });
    } catch (error) {
      client.sendBrowserAutomationExecuteResponse({
        type: "browser.automation.execute.response",
        payload: normalizeThrownBridgeError(request.requestId, error),
      });
    }
    return;
  }

  if (!executeAutomationCommand) {
    client.sendBrowserAutomationExecuteResponse({
      type: "browser.automation.execute.response",
      payload: browserAutomationFailure({
        requestId: request.requestId,
        code: "browser_unsupported",
        message: "Browser automation is not available in this app runtime.",
      }),
    });
    return;
  }

  client.sendBrowserAutomationExecuteResponse({
    type: "browser.automation.execute.response",
    payload: await forwardAutomationRequest({
      request,
      serverId,
      ensureResidentBrowserWebview,
      applyInactiveBrowserWebviewViewport,
      getResidentBrowserWebview,
      getResidentBrowserWebviewPartition,
      removeResidentBrowserWebview,
      executeAutomationCommand,
      readHostBrowserRouting,
      prepareHostBrowserPartition,
      ...(registrationWaitTimeoutMs !== undefined ? { registrationWaitTimeoutMs } : {}),
      ...(registrationPollIntervalMs !== undefined ? { registrationPollIntervalMs } : {}),
    }),
  });
}

function resolveWorkspaceUploadRoot(input: {
  serverId: string;
  workspaceId: string;
  readHostBrowserRouting: typeof readHostBrowserRoutingDefault;
}): string | null {
  if (input.readHostBrowserRouting(input.serverId).kind !== "local") {
    return null;
  }
  const directory = useSessionStore
    .getState()
    .sessions[input.serverId]?.workspaces.get(input.workspaceId)
    ?.workspaceDirectory?.trim();
  return directory || null;
}

async function forwardAutomationRequest(params: {
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
  ensureResidentBrowserWebview: typeof ensureResidentBrowserWebviewDefault;
  applyInactiveBrowserWebviewViewport: typeof applyInactiveBrowserWebviewViewportDefault;
  getResidentBrowserWebview: typeof getResidentBrowserWebviewDefault;
  getResidentBrowserWebviewPartition: typeof getResidentBrowserWebviewPartitionDefault;
  removeResidentBrowserWebview: typeof removeResidentBrowserWebviewDefault;
  executeAutomationCommand: NonNullable<DesktopHostBridge["browser"]>["executeAutomationCommand"];
  readHostBrowserRouting: typeof readHostBrowserRoutingDefault;
  prepareHostBrowserPartition: typeof prepareHostBrowserPartitionDefault;
  registrationWaitTimeoutMs?: number;
  registrationPollIntervalMs?: number;
}): Promise<BrowserAutomationResponsePayload> {
  const {
    request,
    serverId,
    ensureResidentBrowserWebview,
    applyInactiveBrowserWebviewViewport,
    getResidentBrowserWebview,
    getResidentBrowserWebviewPartition,
    removeResidentBrowserWebview,
    executeAutomationCommand,
    readHostBrowserRouting,
    prepareHostBrowserPartition,
    registrationWaitTimeoutMs,
    registrationPollIntervalMs,
  } = params;
  const normalizedServerId = serverId?.trim();
  const normalizedWorkspaceId = request.workspaceId?.trim();
  if (!normalizedServerId || !normalizedWorkspaceId) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_denied",
      message: "Browser automation requires a server and workspace context.",
    });
  }
  if (!executeAutomationCommand) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message: "Browser automation is not available in this app runtime.",
    });
  }

  const uploadRoot = resolveWorkspaceUploadRoot({
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
    readHostBrowserRouting,
  });

  try {
    await waitForBrowserHydration();
    await waitForWorkspaceLayoutHydration();
    const savedTab = savedBrowserTabForRequest({ request, serverId: normalizedServerId });
    if (savedTab) {
      const registered = await isBrowserTabRegistered({
        request,
        browserId: savedTab.browserId,
        serverId: normalizedServerId,
        executeAutomationCommand,
      });
      if (!registered) {
        const outcome = await loadSavedTabOnce({
          request,
          savedTab,
          serverId: normalizedServerId,
          workspaceId: normalizedWorkspaceId,
          readHostBrowserRouting,
          prepareHostBrowserPartition,
          ensureResidentBrowserWebview,
          applyInactiveBrowserWebviewViewport,
          getResidentBrowserWebview,
          getResidentBrowserWebviewPartition,
          removeResidentBrowserWebview,
          executeAutomationCommand,
          ...(registrationWaitTimeoutMs !== undefined ? { registrationWaitTimeoutMs } : {}),
          ...(registrationPollIntervalMs !== undefined ? { registrationPollIntervalMs } : {}),
        });
        if (outcome.kind === "failure") {
          return browserAutomationFailure({
            requestId: request.requestId,
            code: "browser_unsupported",
            message: outcome.message,
          });
        }
        if (outcome.kind === "missing") {
          return browserAutomationFailure({
            requestId: request.requestId,
            code: "browser_tab_not_found",
            message: `No browser tab found for ID: ${savedTab.browserId}`,
          });
        }
        if (outcome.kind === "timeout") {
          return browserAutomationFailure({
            requestId: request.requestId,
            code: "browser_timeout",
            message: `Timed out waiting for browser tab ${savedTab.browserId} to load in the browser automation host. Retry the request.`,
            retryable: true,
          });
        }
      }
    }
    const payload = await executeAutomationCommand(request, {
      serverId: normalizedServerId,
      uploadRoot,
    });
    return normalizeBridgePayload(
      request.requestId,
      withSavedBrowserTabs({ request, payload, serverId: normalizedServerId }),
    );
  } catch (error) {
    return normalizeThrownBridgeError(request.requestId, error);
  }
}

type SavedTabLoadOutcome =
  | { kind: "loaded" }
  | { kind: "timeout" }
  | { kind: "missing" }
  | { kind: "failure"; message: string };

const pendingSavedTabLoads = new Map<string, Promise<SavedTabLoadOutcome>>();

function waitForWorkspaceLayoutHydration(): Promise<void> {
  if (useWorkspaceLayoutStore.persist.hasHydrated()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const unsubscribe = useWorkspaceLayoutStore.persist.onFinishHydration(() => {
      unsubscribe();
      resolve();
    });
  });
}

async function loadSavedTabOnce(params: {
  request: BrowserAutomationExecuteRequest;
  savedTab: SavedBrowserTab;
  serverId: string;
  workspaceId: string;
  readHostBrowserRouting: typeof readHostBrowserRoutingDefault;
  prepareHostBrowserPartition: typeof prepareHostBrowserPartitionDefault;
  ensureResidentBrowserWebview: typeof ensureResidentBrowserWebviewDefault;
  applyInactiveBrowserWebviewViewport: typeof applyInactiveBrowserWebviewViewportDefault;
  getResidentBrowserWebview: typeof getResidentBrowserWebviewDefault;
  getResidentBrowserWebviewPartition: typeof getResidentBrowserWebviewPartitionDefault;
  removeResidentBrowserWebview: typeof removeResidentBrowserWebviewDefault;
  executeAutomationCommand: NonNullable<
    NonNullable<DesktopHostBridge["browser"]>["executeAutomationCommand"]
  >;
  registrationWaitTimeoutMs?: number;
  registrationPollIntervalMs?: number;
}): Promise<SavedTabLoadOutcome> {
  const key = `${params.serverId}:${params.savedTab.browserId}`;
  const pending = pendingSavedTabLoads.get(key);
  if (pending) {
    return pending;
  }
  const load = (async (): Promise<SavedTabLoadOutcome> => {
    const { savedTab, serverId } = params;
    const isRemoteHost = params.readHostBrowserRouting(serverId).kind === "remote";
    const routingMode = resolveBrowserRoutingMode(
      { routingMode: savedTab.routingMode },
      isRemoteHost,
    );
    let partition: string | undefined;
    if (routingMode === "host") {
      const prepared = await params.prepareHostBrowserPartition(serverId, {
        profileSlug: savedTab.profileSlug,
      });
      if (!prepared.ok) {
        return { kind: "failure", message: prepared.message };
      }
      partition = prepared.partition;
    } else {
      partition = getBrowserProfilePartition(savedTab.profileSlug);
    }
    const stillExists =
      getBrowserRecord(savedTab.browserId) !== undefined &&
      findWorkspaceBrowserTab({
        serverId,
        workspaceId: params.workspaceId,
        browserId: savedTab.browserId,
      }) !== null;
    if (!stillExists) {
      return { kind: "missing" };
    }
    const loaded = await loadSavedBrowserTab({ ...params, partition });
    return loaded ? { kind: "loaded" } : { kind: "timeout" };
  })();
  pendingSavedTabLoads.set(key, load);
  try {
    return await load;
  } finally {
    if (pendingSavedTabLoads.get(key) === load) {
      pendingSavedTabLoads.delete(key);
    }
  }
}

async function isBrowserTabRegistered(params: {
  request: BrowserAutomationExecuteRequest;
  browserId: string;
  serverId: string;
  executeAutomationCommand: NonNullable<
    NonNullable<DesktopHostBridge["browser"]>["executeAutomationCommand"]
  >;
}): Promise<boolean> {
  const payload = await listRegisteredTabs({
    request: params.request,
    serverId: params.serverId,
    executeAutomationCommand: params.executeAutomationCommand,
  });
  return (
    payload.ok &&
    payload.result.command === "list_tabs" &&
    payload.result.tabs.some((tab) => tab.browserId === params.browserId)
  );
}

async function listRegisteredTabs(params: {
  request: BrowserAutomationExecuteRequest;
  serverId: string;
  executeAutomationCommand: NonNullable<
    NonNullable<DesktopHostBridge["browser"]>["executeAutomationCommand"]
  >;
}): Promise<BrowserAutomationResponsePayload> {
  return params.executeAutomationCommand(
    {
      type: "browser.automation.execute.request",
      requestId: `${params.request.requestId}:list_tabs`,
      agentId: params.request.agentId,
      cwd: params.request.cwd,
      workspaceId: params.request.workspaceId,
      command: { command: "list_tabs", args: {} },
    },
    { serverId: params.serverId, uploadRoot: null },
  );
}

interface SavedBrowserTab {
  browserId: string;
  url: string;
  title: string;
  profileSlug: string;
  routingMode?: BrowserRoutingMode;
  viewport: BrowserViewport;
}

function listSavedWorkspaceBrowserTabs(input: {
  serverId?: string;
  workspaceId?: string;
}): SavedBrowserTab[] {
  if (!input.serverId || !input.workspaceId) {
    return [];
  }
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId: input.serverId,
    workspaceId: input.workspaceId,
  });
  if (!workspaceKey) {
    return [];
  }
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
  if (!layout) {
    return [];
  }
  const browsersById = useBrowserStore.getState().browsersById;
  const tabs: SavedBrowserTab[] = [];
  const seen = new Set<string>();
  for (const tab of collectAllTabs(layout.root)) {
    if (tab.target.kind !== "browser") {
      continue;
    }
    const browserId = tab.target.browserId;
    const record = browsersById[browserId];
    if (!record || seen.has(browserId)) {
      continue;
    }
    seen.add(browserId);
    tabs.push({
      browserId,
      url: record.url,
      title: record.title,
      profileSlug: record.profileSlug,
      routingMode: record.routingMode,
      viewport: record.viewport,
    });
  }
  return tabs;
}

function savedBrowserTabForRequest(input: {
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
}): SavedBrowserTab | null {
  const browserId = browserIdForCommand(input.request.command);
  if (!browserId) {
    return null;
  }
  return (
    listSavedWorkspaceBrowserTabs({
      serverId: input.serverId,
      workspaceId: input.request.workspaceId,
    }).find((tab) => tab.browserId === browserId) ?? null
  );
}

function browserIdForCommand(command: BrowserAutomationExecuteRequest["command"]): string | null {
  if (command.command === "list_tabs" || command.command === "new_tab") {
    return null;
  }
  return "browserId" in command.args ? command.args.browserId : null;
}

function withSavedBrowserTabs(input: {
  request: BrowserAutomationExecuteRequest;
  payload: BrowserAutomationResponsePayload;
  serverId?: string;
}): BrowserAutomationResponsePayload {
  const { request, payload, serverId } = input;
  if (!payload.ok || payload.result.command !== "list_tabs") {
    return payload;
  }
  const workspaceId = request.workspaceId;
  if (!workspaceId) {
    return payload;
  }
  const liveBrowserIds = new Set(payload.result.tabs.map((tab) => tab.browserId));
  const unloadedTabs = listSavedWorkspaceBrowserTabs({ serverId, workspaceId }).filter(
    (tab) => !liveBrowserIds.has(tab.browserId),
  );
  if (unloadedTabs.length === 0) {
    return payload;
  }
  return {
    ...payload,
    result: {
      command: "list_tabs",
      tabs: [
        ...payload.result.tabs,
        ...unloadedTabs.map((tab) => ({
          browserId: tab.browserId,
          workspaceId,
          url: tab.url,
          title: tab.title,
          isActive: false,
          isLoading: false,
        })),
      ],
    },
  };
}

async function loadSavedBrowserTab(params: {
  request: BrowserAutomationExecuteRequest;
  savedTab: SavedBrowserTab;
  serverId: string;
  workspaceId: string;
  partition?: string;
  ensureResidentBrowserWebview: typeof ensureResidentBrowserWebviewDefault;
  applyInactiveBrowserWebviewViewport: typeof applyInactiveBrowserWebviewViewportDefault;
  getResidentBrowserWebview: typeof getResidentBrowserWebviewDefault;
  getResidentBrowserWebviewPartition: typeof getResidentBrowserWebviewPartitionDefault;
  removeResidentBrowserWebview: typeof removeResidentBrowserWebviewDefault;
  executeAutomationCommand: NonNullable<
    NonNullable<DesktopHostBridge["browser"]>["executeAutomationCommand"]
  >;
  registrationWaitTimeoutMs?: number;
  registrationPollIntervalMs?: number;
}): Promise<boolean> {
  const { request, savedTab, serverId, workspaceId, partition } = params;
  const existingWebview = params.getResidentBrowserWebview(savedTab.browserId);
  const existingPartition =
    existingWebview !== null ? params.getResidentBrowserWebviewPartition(existingWebview) : null;
  const reusesExistingWebview =
    existingWebview !== null &&
    (partition === undefined || existingPartition === null || existingPartition === partition);
  let webview: HTMLElement | null = existingWebview;
  if (!reusesExistingWebview) {
    webview = params.ensureResidentBrowserWebview({
      browserId: savedTab.browserId,
      serverId,
      workspaceId,
      url: savedTab.url,
      ...(partition ? { partition } : {}),
    });
  }
  if (!webview) {
    return false;
  }
  if (savedTab.viewport.mode === "fixed") {
    params.applyInactiveBrowserWebviewViewport(savedTab.browserId, webview, savedTab.viewport);
  }
  let registered = false;
  try {
    registered = await waitForBrowserRegistration({
      request,
      browserId: savedTab.browserId,
      serverId,
      workspaceId,
      executeAutomationCommand: params.executeAutomationCommand,
      ...(params.registrationWaitTimeoutMs !== undefined
        ? { timeoutMs: params.registrationWaitTimeoutMs }
        : {}),
      ...(params.registrationPollIntervalMs !== undefined
        ? { pollIntervalMs: params.registrationPollIntervalMs }
        : {}),
    });
  } catch (error) {
    if (!reusesExistingWebview) {
      params.removeResidentBrowserWebview(savedTab.browserId);
    }
    throw error;
  }
  if (!registered && !reusesExistingWebview) {
    params.removeResidentBrowserWebview(savedTab.browserId);
  }
  return registered;
}

async function resizeBrowserTabForRequest(params: {
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
}): Promise<BrowserAutomationResponsePayload> {
  const { request, serverId } = params;
  const command = request.command as Extract<
    BrowserAutomationExecuteRequest["command"],
    { command: "resize" }
  >;
  const browserId = command.args.browserId;
  const normalizedServerId = serverId?.trim();
  const normalizedWorkspaceId = request.workspaceId?.trim();
  if (!normalizedServerId || !normalizedWorkspaceId) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_denied",
      message: "Cannot resize a browser tab without a workspace context.",
    });
  }

  if (
    !findWorkspaceBrowserTab({
      serverId: normalizedServerId,
      workspaceId: normalizedWorkspaceId,
      browserId,
    }) ||
    !getBrowserRecord(browserId)
  ) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_tab_not_found",
      message: `No browser tab found for ID: ${browserId}`,
    });
  }

  const dimensions = resizeResidentBrowserWebview({
    browserId,
    width: command.args.width,
    height: command.args.height,
  });
  if (!dimensions) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_tab_not_found",
      message: `No browser tab found for ID: ${browserId}`,
    });
  }
  useBrowserStore
    .getState()
    .setBrowserViewport(browserId, createFixedBrowserViewport(dimensions.width, dimensions.height));

  if (!(await waitForGuestViewport(browserId, dimensions))) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_timeout",
      message: "The browser page did not reach the requested viewport size.",
    });
  }

  return {
    requestId: request.requestId,
    ok: true,
    result: {
      command: "resize",
      browserId,
      width: dimensions.width,
      height: dimensions.height,
    },
  };
}

async function closeBrowserTabForRequest(params: {
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
  browserHost: DesktopHostBridge["browser"] | undefined;
}): Promise<BrowserAutomationResponsePayload> {
  const { request, serverId, browserHost } = params;
  const command = request.command as Extract<
    BrowserAutomationExecuteRequest["command"],
    { command: "close_tab" }
  >;
  const browserId = command.args.browserId;
  const workspaceId = request.workspaceId;
  const workspaceTab = serverId
    ? findWorkspaceBrowserTab({ serverId, workspaceId, browserId })
    : null;
  if (!workspaceTab && (!serverId || !workspaceId)) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message: "Cannot close a browser tab without a workspace context.",
    });
  }
  if (!workspaceTab || !getBrowserRecord(browserId)) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_tab_not_found",
      message: `No browser tab found for ID: ${browserId}`,
    });
  }

  await discardBrowserTab(workspaceTab.workspaceKey, workspaceTab.tabId, browserId, browserHost);

  return {
    requestId: request.requestId,
    ok: true,
    result: { command: "close_tab", browserId },
  };
}

async function discardBrowserTab(
  workspaceKey: string,
  tabId: string | null,
  browserId: string,
  browserHost: DesktopHostBridge["browser"] | undefined,
) {
  if (tabId) useWorkspaceLayoutStore.getState().closeTab(workspaceKey, tabId);
  useBrowserStore.getState().removeBrowser(browserId);
  removeResidentBrowserWebviewDefault(browserId);
  await browserHost?.unregisterWorkspaceBrowser?.(browserId);
}

function findWorkspaceBrowserTab(input: {
  serverId: string;
  workspaceId: string | undefined;
  browserId: string;
}): { workspaceKey: string; tabId: string } | null {
  if (!input.workspaceId) {
    return null;
  }
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId: input.serverId,
    workspaceId: input.workspaceId,
  });
  if (!workspaceKey) {
    return null;
  }
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
  const tab = layout
    ? collectAllTabs(layout.root).find((candidate) => {
        return (
          candidate.target.kind === "browser" && candidate.target.browserId === input.browserId
        );
      })
    : null;
  return tab ? { workspaceKey, tabId: tab.tabId } : null;
}

async function openBrowserTabForRequest(params: {
  request: BrowserAutomationExecuteRequest;
  serverId?: string;
  browserHost: DesktopHostBridge["browser"] | undefined;
  ensureResidentBrowserWebview: typeof ensureResidentBrowserWebviewDefault;
  readHostBrowserRouting: typeof readHostBrowserRoutingDefault;
  prepareHostBrowserPartition: typeof prepareHostBrowserPartitionDefault;
  registrationWaitTimeoutMs?: number;
  registrationPollIntervalMs?: number;
}): Promise<BrowserAutomationResponsePayload> {
  const {
    request,
    serverId,
    browserHost,
    ensureResidentBrowserWebview,
    readHostBrowserRouting,
    prepareHostBrowserPartition,
    registrationWaitTimeoutMs,
    registrationPollIntervalMs,
  } = params;
  const command = request.command as Extract<
    BrowserAutomationExecuteRequest["command"],
    { command: "new_tab" }
  >;
  const workspaceId = request.workspaceId;
  if (!serverId || !workspaceId) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message: "Cannot create a browser tab without a workspace context.",
    });
  }

  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  if (!workspaceKey) {
    return browserAutomationFailure({
      requestId: request.requestId,
      code: "browser_unsupported",
      message: "Cannot create a browser tab without a workspace context.",
    });
  }

  const hostRouting = readHostBrowserRouting(serverId);
  let targetPartition: string | undefined;
  let routingMode: "host" | "local" | undefined;
  if (hostRouting.kind === "remote") {
    const prepared = await prepareHostBrowserPartition(serverId);
    if (!prepared.ok) {
      return browserAutomationFailure({
        requestId: request.requestId,
        code: "browser_unsupported",
        message: prepared.message,
      });
    }
    targetPartition = prepared.partition;
    routingMode = "host";
  }

  await waitForBrowserHydration();
  const url = command.args.url ?? "about:blank";
  const { browserId, url: normalizedUrl } = createWorkspaceBrowser({
    initialUrl: url,
    routingMode,
  });
  const tabId = useWorkspaceLayoutStore.getState().openTab({
    workspaceKey,
    target: { kind: "browser", browserId },
    intent: "background",
  });

  if (browserHost?.executeAutomationCommand) {
    let registered = false;
    try {
      ensureResidentBrowserWebview({
        browserId,
        serverId,
        workspaceId,
        url: normalizedUrl,
        ...(targetPartition ? { partition: targetPartition } : {}),
      });
      registered = await waitForBrowserRegistration({
        request,
        browserId,
        serverId,
        workspaceId,
        executeAutomationCommand: browserHost.executeAutomationCommand,
        ...(registrationWaitTimeoutMs !== undefined
          ? { timeoutMs: registrationWaitTimeoutMs }
          : {}),
        ...(registrationPollIntervalMs !== undefined
          ? { pollIntervalMs: registrationPollIntervalMs }
          : {}),
      });
    } finally {
      if (!registered) await discardBrowserTab(workspaceKey, tabId, browserId, browserHost);
    }
    if (!registered) {
      return browserAutomationFailure({
        requestId: request.requestId,
        code: "browser_timeout",
        message: `Timed out waiting for browser tab ${browserId} to register with the browser automation host. Try browser_new_tab again.`,
        retryable: true,
      });
    }
  }

  return {
    requestId: request.requestId,
    ok: true,
    result: { command: "new_tab", browserId, workspaceId, url: normalizedUrl },
  };
}

async function waitForBrowserRegistration(params: {
  request: BrowserAutomationExecuteRequest;
  browserId: string;
  serverId: string;
  workspaceId: string;
  executeAutomationCommand: (
    request: BrowserAutomationExecuteRequest,
    context: DesktopAutomationExecutionContext,
  ) => Promise<BrowserAutomationResponsePayload>;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<boolean> {
  const deadline = Date.now() + (params.timeoutMs ?? 5_000);
  while (Date.now() < deadline) {
    const payload = await listRegisteredTabs({
      request: params.request,
      serverId: params.serverId,
      executeAutomationCommand: params.executeAutomationCommand,
    });
    if (payload.ok && payload.result.command === "list_tabs") {
      if (payload.result.tabs.some((tab) => tab.browserId === params.browserId)) {
        return true;
      }
    }
    await delay(params.pollIntervalMs ?? 100);
  }
  return false;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeBridgePayload(
  requestId: string,
  payload: BrowserAutomationResponsePayload,
): BrowserAutomationResponsePayload {
  return { ...payload, requestId } as BrowserAutomationResponsePayload;
}

function normalizeThrownBridgeError(
  requestId: string,
  error: unknown,
): BrowserAutomationFailurePayload {
  const typed = readTypedBrowserAutomationError(error);
  if (typed) {
    return browserAutomationFailure({ requestId, ...typed });
  }

  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("No handler registered")) {
    return browserAutomationFailure({
      requestId,
      code: "browser_unsupported",
      message: "Browser automation is not implemented by this app build yet.",
    });
  }

  return browserAutomationFailure({
    requestId,
    code: "browser_unknown_error",
    message: message || "Browser automation failed.",
  });
}

function readTypedBrowserAutomationError(
  value: unknown,
): { code: BrowserAutomationErrorCode; message: string; retryable?: boolean } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.code !== "string" || !record.code.startsWith("browser_")) {
    return null;
  }
  if (typeof record.message !== "string" || record.message.length === 0) {
    return null;
  }
  return {
    code: record.code as BrowserAutomationErrorCode,
    message: record.message,
    ...(typeof record.retryable === "boolean" ? { retryable: record.retryable } : {}),
  };
}

function browserAutomationFailure(params: {
  requestId: string;
  code: BrowserAutomationErrorCode;
  message: string;
  retryable?: boolean;
}): BrowserAutomationFailurePayload {
  return {
    requestId: params.requestId,
    ok: false,
    error: {
      code: params.code,
      message: params.message,
      retryable: params.retryable ?? false,
    },
  };
}
