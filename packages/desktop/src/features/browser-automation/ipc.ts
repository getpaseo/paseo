import { BrowserAutomationExecuteRequestSchema } from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type {
  BrowserAutomationConsoleLogEntry,
  BrowserAutomationDialogEvent,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type {
  AutomationExecutionContext,
  BrowserRegistry,
  TabContents,
  TabImage,
} from "./service.js";
import type { IsolatedKeyboardInputEvent } from "./trusted-input.js";
import { CdpSessionQueue, type CdpCommandSender } from "./cdp-session-queue.js";
import {
  dialogAcceptValue,
  handledDialogEvent,
  MAX_DIALOGS_PER_COMMAND,
  promptShimDrainScript,
  promptShimInstallScript,
  promptShimRestoreScript,
} from "./dialog-handling.js";
import { BrowserTabClosedError, executeAutomationCommand } from "./service.js";
import {
  guardHostPointerFocus,
  type FocusGuardHostWebContents,
  type PointerFocusGuardResult,
} from "./focus-guard.js";
import { BrowserSnapshotEngine } from "./snapshot-engine.js";
import {
  listRegisteredPaseoBrowserIdsForWorkspace,
  getPaseoBrowserWebContentsForHostWindow,
  getWorkspaceActivePaseoBrowserIdForHostWindow,
  getPaseoBrowserScope,
  type BrowserWorkspaceScope,
} from "../browser-webviews/index.js";

const MAX_CONSOLE_MESSAGES_PER_TAB = 200;
const consoleMessagesByContentsId = new Map<number, BrowserAutomationConsoleLogEntry[]>();
const cdpQueuesByContentsId = new Map<number, CdpSessionQueue>();
const dialogMonitorsByContentsId = new Map<number, DialogMonitor>();
const documentGenerationByContentsId = new Map<number, number>();
const observedContentsIds = new Set<number>();

interface SnapshotHostWebContents {
  readonly id: number;
  once(event: "destroyed", listener: () => void): void;
}

export class HostSnapshotEngineRegistry {
  private readonly entries = new Map<
    number,
    { hostContents: SnapshotHostWebContents; snapshotEngine: BrowserSnapshotEngine }
  >();

  public get(hostContents: SnapshotHostWebContents): BrowserSnapshotEngine {
    const existing = this.entries.get(hostContents.id);
    if (existing) {
      return existing.snapshotEngine;
    }
    const snapshotEngine = new BrowserSnapshotEngine();
    const entry = { hostContents, snapshotEngine };
    this.entries.set(hostContents.id, entry);
    hostContents.once("destroyed", () => {
      if (this.entries.get(hostContents.id) === entry) {
        this.entries.delete(hostContents.id);
      }
    });
    return snapshotEngine;
  }
}

const hostSnapshotEngines = new HostSnapshotEngineRegistry();

interface WebContentsDebugger {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  sendCommand(command: string, params?: Record<string, unknown>): Promise<unknown>;
  on?(
    event: "message",
    listener: (event: unknown, method: string, params?: Record<string, unknown>) => void,
  ): void;
  on?(event: "detach", listener: () => void): void;
}

interface BrowserAutomationFrame {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

interface BrowserAutomationMainFrame {
  readonly framesInSubtree: ReadonlyArray<BrowserAutomationFrame>;
}

interface BrowserAutomationWebContents {
  on(
    event: "console-message",
    listener: (
      event: unknown,
      level: unknown,
      message: unknown,
      line: unknown,
      sourceId: unknown,
    ) => void,
  ): unknown;
  on(
    event: "did-start-navigation",
    listener: (event: unknown, url: string, isSameDocument: boolean, isMainFrame: boolean) => void,
  ): unknown;
  on(event: "did-navigate", listener: () => void): unknown;
  on(event: "render-process-gone", listener: (event: unknown, details: unknown) => void): unknown;
  once(event: "destroyed", listener: () => void): unknown;
  removeListener(event: "destroyed", listener: () => void): void;
  readonly id: number;
  readonly debugger: WebContentsDebugger;
  readonly mainFrame?: BrowserAutomationMainFrame;
  getURL(): string;
  getTitle(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  isLoading(): boolean;
  isDestroyed(): boolean;
  executeJavaScript(code: string): Promise<unknown>;
  loadURL(url: string): Promise<void>;
  goBack(): void;
  goForward(): void;
  reload(): void;
  beginFrameSubscription(onlyDirty: boolean, callback: (image: TabImage) => void): void;
  endFrameSubscription(): void;
  invalidate(): void;
  getBackgroundThrottling(): boolean;
  setBackgroundThrottling(allowed: boolean): void;
  sendInputEvent(event: IsolatedKeyboardInputEvent): void;
  insertText(text: string): Promise<void>;
}

export function adaptWebContents(
  contents: BrowserAutomationWebContents,
  options?: { guardPointerFocus?: () => Promise<PointerFocusGuardResult> },
): TabContents {
  const contentsId = contents.id;
  observeGuestContents(contents, contentsId);
  const cdpQueue = getCdpQueue(contentsId);
  const sendDebugCommand = createDebugCommandSender(contents, cdpQueue);
  const dialogMonitor = getDialogMonitor(contents, contentsId, sendDebugCommand);
  return {
    id: contentsId,
    getURL: () => contents.getURL(),
    getTitle: () => contents.getTitle(),
    canGoBack: () => contents.canGoBack(),
    canGoForward: () => contents.canGoForward(),
    isLoading: () => contents.isLoading(),
    isDestroyed: () => contents.isDestroyed(),
    executeJavaScript: (code: string) =>
      executePageScript({ contents, contentsId, cdpQueue, code }),
    executeJavaScriptInAllFrames: async (code: string) => {
      const frames = contents.mainFrame?.framesInSubtree;
      if (!frames || frames.length === 0) {
        return [await executePageScript({ contents, contentsId, cdpQueue, code })];
      }
      return Promise.all(frames.map((frame) => frame.executeJavaScript(code).catch(() => false)));
    },
    loadURL: (url: string) => contents.loadURL(url),
    goBack: () => contents.goBack(),
    goForward: () => contents.goForward(),
    reload: () => contents.reload(),
    captureFrame: (signal) => captureViewportFrame(contents, signal),
    invalidate: () => contents.invalidate(),
    withFrameProduction: async (capture) => {
      const previous = contents.getBackgroundThrottling();
      contents.setBackgroundThrottling(false);
      try {
        return await capture();
      } finally {
        if (!contents.isDestroyed()) contents.setBackgroundThrottling(previous);
      }
    },
    sendInputEvent: (event) => contents.sendInputEvent(event),
    insertText: (text) => contents.insertText(text),
    ...(options?.guardPointerFocus ? { guardPointerFocus: options.guardPointerFocus } : {}),
    getConsoleMessages: () => consoleMessagesByContentsId.get(contentsId) ?? [],
    captureDialogs: (task) => dialogMonitor.capture(task),
    sendDebugCommand,
  };
}

interface CdpRuntimeEvaluateExceptionDetails {
  text?: string;
  exception?: {
    description?: string;
    value?: unknown;
  };
}

interface CdpRuntimeEvaluateResponse {
  result?: { value?: unknown };
  exceptionDetails?: CdpRuntimeEvaluateExceptionDetails;
}

function sendAttachedDebugCommand(input: {
  contents: BrowserAutomationWebContents;
  command: string;
  params?: Record<string, unknown>;
}): Promise<unknown> {
  if (!input.contents.debugger.isAttached()) {
    input.contents.debugger.attach("1.3");
  }
  return input.contents.debugger.sendCommand(input.command, input.params ?? {});
}

function createDebugCommandSender(
  contents: BrowserAutomationWebContents,
  cdpQueue: CdpSessionQueue,
): CdpCommandSender {
  return (command, params) =>
    cdpQueue.run(() => sendAttachedDebugCommand({ contents, command, params }));
}

async function dispatchDebugCommand(input: {
  contents: BrowserAutomationWebContents;
  cdpQueue: CdpSessionQueue;
  command: string;
  params: Record<string, unknown>;
  beforeDispatch?: () => void;
}): Promise<unknown> {
  // Serialize debugger attachment and CDP dispatch on the per-tab queue, then release the queue
  // before awaiting page code so an unfinished promise cannot stall subsequent tools on the tab.
  const pending = await input.cdpQueue.run(async () => {
    input.beforeDispatch?.();
    const response = sendAttachedDebugCommand({
      contents: input.contents,
      command: input.command,
      params: input.params,
    });
    response.catch(() => {});
    return { response };
  });
  return pending.response;
}

/**
 * A document sandboxed without `allow-scripts` refuses every injected script. DevTools can still
 * evaluate there, and the scripts of the document itself stay blocked.
 */
async function executePageScript(input: {
  contents: BrowserAutomationWebContents;
  contentsId: number;
  cdpQueue: CdpSessionQueue;
  code: string;
}): Promise<unknown> {
  const { contents, contentsId, cdpQueue, code } = input;
  const startGeneration = contents.isDestroyed() ? null : getDocumentGeneration(contentsId);
  try {
    return await contents.executeJavaScript(code);
  } catch (error) {
    if (startGeneration === null) {
      throw error;
    }
    if (!isSameLiveDocument({ contents, contentsId, expectedGeneration: startGeneration })) {
      throw error;
    }
    const documentRunsScripts = await runsScripts(contents);
    if (documentRunsScripts) {
      throw error;
    }
    const evaluated = (await dispatchDebugCommand({
      contents,
      cdpQueue,
      command: "Runtime.evaluate",
      params: {
        expression: code,
        awaitPromise: true,
        returnByValue: true,
      },
      beforeDispatch: () => {
        if (!isSameLiveDocument({ contents, contentsId, expectedGeneration: startGeneration })) {
          throw error;
        }
      },
    })) as CdpRuntimeEvaluateResponse | undefined;
    const thrown = evaluated?.exceptionDetails;
    if (thrown) {
      throw new Error(formatCdpException(thrown), { cause: error });
    }
    return evaluated?.result?.value;
  }
}

function getDocumentGeneration(contentsId: number): number {
  return documentGenerationByContentsId.get(contentsId) ?? 0;
}

function isSameLiveDocument(input: {
  contents: BrowserAutomationWebContents;
  contentsId: number;
  expectedGeneration: number;
}): boolean {
  return (
    !input.contents.isDestroyed() &&
    getDocumentGeneration(input.contentsId) === input.expectedGeneration
  );
}

function formatCdpException(details: CdpRuntimeEvaluateExceptionDetails): string {
  const description = details.exception?.description;
  if (typeof description === "string" && description.length > 0) {
    return description;
  }
  if (details.exception && "value" in details.exception && details.exception.value !== undefined) {
    return String(details.exception.value);
  }
  if (typeof details.text === "string" && details.text.length > 0) {
    return details.text;
  }
  return "Script failed to execute";
}

async function runsScripts(contents: BrowserAutomationWebContents): Promise<boolean> {
  try {
    await contents.executeJavaScript("0");
    return true;
  } catch {
    return false;
  }
}

function captureViewportFrame(
  contents: BrowserAutomationWebContents,
  signal: AbortSignal,
): Promise<TabImage> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => {
      signal.removeEventListener("abort", abort);
      contents.removeListener("destroyed", destroyed);
      if (!contents.isDestroyed()) contents.endFrameSubscription();
    };
    const abort = () => {
      stop();
      reject(signal.reason);
    };
    const destroyed = () => {
      stop();
      reject(new BrowserTabClosedError());
    };
    signal.addEventListener("abort", abort, { once: true });
    contents.once("destroyed", destroyed);
    try {
      // A resized resident guest can paint while capturePage's surface-copy
      // request remains pending. Subscribe to its rendered frames instead.
      contents.beginFrameSubscription(false, (image) => {
        stop();
        resolve(image);
      });
    } catch (error) {
      stop();
      reject(error);
    }
  });
}

function getCdpQueue(contentsId: number): CdpSessionQueue {
  const existing = cdpQueuesByContentsId.get(contentsId);
  if (existing) {
    return existing;
  }
  const queue = new CdpSessionQueue();
  cdpQueuesByContentsId.set(contentsId, queue);
  return queue;
}

function observeGuestContents(contents: BrowserAutomationWebContents, contentsId: number): void {
  if (observedContentsIds.has(contentsId)) {
    return;
  }
  observedContentsIds.add(contentsId);
  documentGenerationByContentsId.set(contentsId, 0);
  const advanceDocumentGeneration = () => {
    documentGenerationByContentsId.set(contentsId, getDocumentGeneration(contentsId) + 1);
  };
  contents.on("did-start-navigation", (_event, _url, isSameDocument, isMainFrame) => {
    if (isMainFrame && !isSameDocument) {
      advanceDocumentGeneration();
    }
  });
  contents.on("did-navigate", advanceDocumentGeneration);
  contents.on("render-process-gone", advanceDocumentGeneration);
  contents.on("console-message", (_event, level, message, line, sourceId) => {
    const entry = normalizeConsoleMessage({ level, message, line, sourceId });
    const messages = consoleMessagesByContentsId.get(contentsId) ?? [];
    messages.push(entry);
    consoleMessagesByContentsId.set(contentsId, messages.slice(-MAX_CONSOLE_MESSAGES_PER_TAB));
  });
  contents.once("destroyed", () => {
    observedContentsIds.delete(contentsId);
    consoleMessagesByContentsId.delete(contentsId);
    cdpQueuesByContentsId.delete(contentsId);
    dialogMonitorsByContentsId.delete(contentsId);
    documentGenerationByContentsId.delete(contentsId);
  });
}

function getDialogMonitor(
  contents: BrowserAutomationWebContents,
  contentsId: number,
  sendDebugCommand: CdpCommandSender,
): DialogMonitor {
  const existing = dialogMonitorsByContentsId.get(contentsId);
  if (existing) {
    return existing;
  }
  const monitor = new DialogMonitor(contents, contentsId, sendDebugCommand);
  dialogMonitorsByContentsId.set(contentsId, monitor);
  return monitor;
}

class DialogMonitor {
  private enabled = false;
  private listenerRegistered = false;
  private detachGeneration = 0;
  private readonly activeCollectors: DialogCollector[] = [];

  public constructor(
    private readonly contents: BrowserAutomationWebContents,
    private readonly contentsId: number,
    private readonly sendDebugCommand: CdpCommandSender,
  ) {}

  public async capture<T>(
    task: () => Promise<T>,
  ): Promise<{ result: T; dialogs: BrowserAutomationDialogEvent[] }> {
    const collector: DialogCollector = { dialogs: [] };
    const setupDetachGeneration = this.detachGeneration;
    try {
      await this.enable();
      await this.installPromptShim();
    } catch (error) {
      if (this.contents.isDestroyed() || this.detachGeneration !== setupDetachGeneration) {
        throw error;
      }
      console.warn("[browser-automation] Dialog capture unavailable; running command without it", {
        contentsId: this.contentsId,
        error,
      });
      return { result: await task(), dialogs: [] };
    }
    this.activeCollectors.push(collector);
    try {
      const result = await task();
      this.recordPromptShimDialogs(await this.drainPromptShim());
      return { result, dialogs: collector.dialogs };
    } finally {
      const index = this.activeCollectors.indexOf(collector);
      if (index >= 0) {
        this.activeCollectors.splice(index, 1);
      }
      if (this.activeCollectors.length === 0) {
        await this.restorePromptShim();
      }
    }
  }

  private async enable(): Promise<void> {
    if (this.enabled) {
      return;
    }
    if (!this.contents.debugger.on) {
      return;
    }
    if (!this.listenerRegistered) {
      this.listenerRegistered = true;
      this.contents.debugger.on("message", (_event, method, params) => {
        if (method !== "Page.javascriptDialogOpening") {
          return;
        }
        if (this.activeCollectors.length === 0) {
          return;
        }
        void this.handleOpening(params ?? {});
      });
      this.contents.debugger.on("detach", () => {
        this.enabled = false;
        this.detachGeneration += 1;
      });
    }
    await this.sendDebugCommand("Page.enable");
    this.enabled = true;
  }

  private async handleOpening(params: Record<string, unknown>): Promise<void> {
    const event = handledDialogEvent(params);
    for (const collector of this.activeCollectors) {
      this.recordDialogs(collector, [event]);
    }
    await this.sendDialogResponseCommand("Page.handleJavaScriptDialog", {
      accept: dialogAcceptValue(event.type),
    });
  }

  private async installPromptShim(): Promise<void> {
    await this.sendDebugCommand("Runtime.evaluate", {
      expression: promptShimInstallScript(),
      returnByValue: true,
    });
  }

  private async drainPromptShim(): Promise<BrowserAutomationDialogEvent[]> {
    try {
      const result = (await this.sendDebugCommand("Runtime.evaluate", {
        expression: promptShimDrainScript(),
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      return parsePromptShimDialogs(result.result?.value);
    } catch {
      return [];
    }
  }

  private async restorePromptShim(): Promise<void> {
    try {
      await this.sendDebugCommand("Runtime.evaluate", {
        expression: promptShimRestoreScript(),
        returnByValue: true,
      });
    } catch {
      // Navigation can destroy the execution context before cleanup runs; the next page has no shim.
    }
  }

  private recordDialogs(collector: DialogCollector, dialogs: BrowserAutomationDialogEvent[]): void {
    for (const dialog of dialogs) {
      if (collector.dialogs.length >= MAX_DIALOGS_PER_COMMAND) {
        return;
      }
      collector.dialogs.push(dialog);
    }
  }

  private recordPromptShimDialogs(dialogs: BrowserAutomationDialogEvent[]): void {
    for (const collector of this.activeCollectors) {
      this.recordDialogs(collector, dialogs);
    }
  }

  private async sendDialogResponseCommand(
    command: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    // Dialogs can block the CDP command that opened them, so the unblocker must not wait behind
    // the per-tab command queue.
    return sendAttachedDebugCommand({ contents: this.contents, command, params });
  }
}

interface DialogCollector {
  dialogs: BrowserAutomationDialogEvent[];
}

function parsePromptShimDialogs(value: unknown): BrowserAutomationDialogEvent[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry): BrowserAutomationDialogEvent[] => {
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const record = entry as Record<string, unknown>;
    if (record.type !== "prompt" || record.action !== "dismissed") {
      return [];
    }
    return [
      {
        type: "prompt",
        message: typeof record.message === "string" ? record.message : "",
        ...(typeof record.defaultValue === "string" ? { defaultValue: record.defaultValue } : {}),
        action: "dismissed",
        timestamp: typeof record.timestamp === "number" ? record.timestamp : Date.now(),
      },
    ];
  });
}

function normalizeConsoleMessage(input: {
  level: unknown;
  message: unknown;
  line: unknown;
  sourceId: unknown;
}): BrowserAutomationConsoleLogEntry {
  return {
    level: typeof input.level === "string" ? input.level : String(input.level ?? "log"),
    message: typeof input.message === "string" ? input.message : String(input.message ?? ""),
    ...(typeof input.sourceId === "string" && input.sourceId.length > 0
      ? { source: input.sourceId }
      : {}),
    ...(typeof input.line === "number" ? { line: input.line } : {}),
    timestamp: Date.now(),
  };
}

function createRegistry(hostContents: FocusGuardHostWebContents): BrowserRegistry {
  const hostWebContentsId = hostContents.id;
  return {
    listRegisteredBrowserIdsForWorkspace: listRegisteredPaseoBrowserIdsForWorkspace,
    getTabContents(browserId: string): TabContents | null {
      const contents = getPaseoBrowserWebContentsForHostWindow(browserId, hostWebContentsId);
      if (!contents) {
        return null;
      }
      return adaptWebContents(contents, {
        guardPointerFocus: () =>
          guardHostPointerFocus({
            hostContents,
            browserId,
          }),
      });
    },
    getBrowserScope: getPaseoBrowserScope,
    getWorkspaceActiveBrowserId(scope: BrowserWorkspaceScope): string | null {
      return getWorkspaceActivePaseoBrowserIdForHostWindow(scope, hostWebContentsId);
    },
  };
}

function parseAutomationExecutionContext(rawContext: unknown): AutomationExecutionContext | null {
  if (typeof rawContext !== "object" || rawContext === null || Array.isArray(rawContext)) {
    return null;
  }
  const record = rawContext as Record<string, unknown>;
  if (typeof record.serverId !== "string" || record.serverId.trim().length === 0) {
    return null;
  }
  if (
    record.uploadRoot !== null &&
    (typeof record.uploadRoot !== "string" || record.uploadRoot.trim().length === 0)
  ) {
    return null;
  }
  return {
    serverId: record.serverId.trim(),
    uploadRoot: typeof record.uploadRoot === "string" ? record.uploadRoot.trim() : null,
  };
}

export async function handleBrowserAutomationCommand({
  event,
  rawRequest,
  rawContext,
}: {
  event: unknown;
  rawRequest: unknown;
  rawContext: unknown;
}) {
  const hostContents = (event as { sender?: FocusGuardHostWebContents }).sender;
  const hostWebContentsId = hostContents?.id;
  if (!hostContents || typeof hostWebContentsId !== "number") {
    return {
      requestId: readRequestId(rawRequest),
      ok: false as const,
      error: {
        code: "browser_unsupported" as const,
        message: "Browser automation requires a host window.",
      },
    };
  }
  const parsedContext = parseAutomationExecutionContext(rawContext);
  if (!parsedContext) {
    return {
      requestId: readRequestId(rawRequest),
      ok: false as const,
      error: {
        code: "browser_unsupported" as const,
        message: "Invalid automation execution context.",
        retryable: false,
      },
    };
  }
  const registry = createRegistry(hostContents);
  const parsed = BrowserAutomationExecuteRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    return {
      requestId: readRequestId(rawRequest),
      ok: false as const,
      error: {
        code: "browser_unsupported" as const,
        message: `Invalid automation request: ${parsed.error.message}`,
        retryable: false,
      },
    };
  }
  return executeAutomationCommand(parsed.data, registry, parsedContext, {
    snapshotEngine: hostSnapshotEngines.get(hostContents),
  });
}

function readRequestId(rawRequest: unknown): string {
  if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
    return "unknown";
  }
  const requestId = (rawRequest as Record<string, unknown>).requestId;
  return typeof requestId === "string" && requestId.length > 0 ? requestId : "unknown";
}
