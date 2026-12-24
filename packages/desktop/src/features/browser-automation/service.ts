import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve as resolvePath } from "node:path";
import { Script } from "node:vm";

import type {
  BrowserAutomationCommand,
  BrowserAutomationConsoleLogEntry,
  BrowserAutomationDialogEvent,
  BrowserAutomationErrorCode,
  BrowserAutomationExecuteResponse,
  BrowserAutomationExecuteRequest,
  BrowserAutomationNetworkLogEntry,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type { BrowserWorkspaceScope } from "../browser-webviews/registry.js";
import { waitForActionableTarget, type ActionabilityResult } from "./actionability.js";
import type { PointerFocusGuardResult } from "./focus-guard.js";
import { captureFullPage, FullPageCaptureUnsupportedError } from "./full-page-capture.js";
import { BrowserSnapshotEngine } from "./snapshot-engine.js";
import {
  dispatchTrustedClick,
  dispatchTrustedDrag,
  dispatchTrustedHover,
  dispatchTrustedKey,
  dispatchTrustedScroll,
  type ClickInputOptions,
  type IsolatedKeyboardInputEvent,
} from "./trusted-input.js";

export interface TabContents {
  readonly id: number;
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
  captureFrame(signal: AbortSignal): Promise<TabImage>;
  decodePng(png: Uint8Array): TabImage;
  createImageFromBitmap(bitmap: Uint8Array, size: { width: number; height: number }): TabImage;
  invalidate(): void;
  withFrameProduction<T>(capture: () => Promise<T>): Promise<T>;
  sendInputEvent(event: IsolatedKeyboardInputEvent): void;
  // Commits text into this tab's focused element. CDP Input.insertText would
  // commit into whichever element has focus in the Paseo window instead.
  insertText(text: string): Promise<void>;
  // Brackets CDP pointer presses that move native Chromium focus into the guest.
  guardPointerFocus?(): Promise<PointerFocusGuardResult>;
  getConsoleMessages?(): BrowserAutomationConsoleLogEntry[];
  captureDialogs?<T>(
    task: () => Promise<T>,
  ): Promise<{ result: T; dialogs: BrowserAutomationDialogEvent[] }>;
  sendDebugCommand?(command: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface TabImage {
  toPNG(): Uint8Array;
  getSize(): { width: number; height: number };
  // Raw 32-bit pixels. Alpha is the fourth byte of each pixel in BGRA and RGBA order alike.
  toBitmap(): Uint8Array;
}

// Electron guest pages have a transparent base background, so a page that has
// painted nothing yet (for example a dev server hiding body until its JS boots)
// yields a frame where every pixel is transparent. That frame is not a
// screenshot of the page.
export function hasPaintedPixels(image: TabImage): boolean {
  const bitmap = image.toBitmap();
  for (let alpha = 3; alpha < bitmap.length; alpha += 4) {
    if (bitmap[alpha] !== 0) {
      return true;
    }
  }
  return false;
}

export interface AutomationExecutionContext {
  serverId: string;
  uploadRoot: string | null;
}

export interface BrowserRegistry {
  listRegisteredBrowserIdsForWorkspace(scope: BrowserWorkspaceScope): string[];
  getTabContents(browserId: string): TabContents | null;
  getBrowserScope(browserId: string): BrowserWorkspaceScope | null;
  getWorkspaceActiveBrowserId(scope: BrowserWorkspaceScope): string | null;
}

export type AutomationCommandPayload = BrowserAutomationExecuteResponse["payload"];
type FailurePayload = Extract<AutomationCommandPayload, { ok: false }>;

const defaultSnapshotEngine = new BrowserSnapshotEngine();
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
const WAIT_POLL_INTERVAL_MS = 25;
const PIXEL_CAPTURE_TIMEOUT_MS = 5_000;
const FULL_PAGE_CAPTURE_TIMEOUT_MS = 30_000;
const FULL_PAGE_RESTORE_TIMEOUT_MS = 2_000;
const PIXEL_CAPTURE_RETRY_INTERVAL_MS = 200;
const SCREENSHOT_NO_FRAME_MESSAGE = "The tab has not painted yet. Retry the screenshot.";
const ALLOWED_PAGE_URL_PROTOCOLS = new Set(["http:", "https:"]);
const MAX_EVALUATE_RESULT_JSON_LENGTH = 80_000;
const MAX_EVALUATE_RESULT_PREVIEW_LENGTH = 79_000;
const MAX_EVALUATE_ERROR_MESSAGE_LENGTH = 2_000;
let pixelCaptureQueue: Promise<void> = Promise.resolve();

function fail(
  requestId: string,
  code: BrowserAutomationErrorCode,
  message: string,
  retryable = false,
): FailurePayload {
  return { requestId, ok: false, error: { code, message, retryable } };
}

async function withDialogCapture(
  contents: TabContents,
  task: () => Promise<AutomationCommandPayload>,
): Promise<AutomationCommandPayload> {
  if (!contents.captureDialogs) {
    return task();
  }
  const { result, dialogs } = await contents.captureDialogs(task);
  return dialogs.length > 0 ? { ...result, dialogs } : result;
}

export class BrowserTabClosedError extends Error {
  public constructor() {
    super("Browser tab has been closed");
    this.name = "BrowserTabClosedError";
  }
}

class ScreenshotNoFrameError extends Error {
  public constructor(message = SCREENSHOT_NO_FRAME_MESSAGE) {
    super(message);
    this.name = "ScreenshotNoFrameError";
  }
}

class FullPageCaptureTimeoutError extends Error {
  public constructor() {
    super("Full-page screenshot exceeded the 30-second capture budget.");
    this.name = "FullPageCaptureTimeoutError";
  }
}

function isScreenshotNoFrameError(error: unknown): error is ScreenshotNoFrameError {
  return error instanceof ScreenshotNoFrameError;
}

function screenshotNoFrameFailure(
  requestId: string,
  error: ScreenshotNoFrameError,
): FailurePayload {
  return fail(requestId, "screenshot_no_frame", error.message, true);
}

async function withPixelCaptureTimeout<T>(
  capture: Promise<T>,
  timeoutMs = PIXEL_CAPTURE_TIMEOUT_MS,
  createTimeoutError: () => Error = () => new ScreenshotNoFrameError(),
): Promise<T> {
  if (timeoutMs <= 0) {
    throw createTimeoutError();
  }
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(createTimeoutError());
    }, timeoutMs);
  });

  try {
    return await Promise.race([capture, timeout]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

async function runSerializedPixelCapture<T>(capture: () => Promise<T>): Promise<T> {
  const previous = pixelCaptureQueue;
  let releaseCurrent = () => {};
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const tail = previous.catch(() => {}).then(() => current);
  pixelCaptureQueue = tail;

  await previous.catch(() => {});
  try {
    return await capture();
  } finally {
    releaseCurrent();
    if (pixelCaptureQueue === tail) {
      pixelCaptureQueue = Promise.resolve();
    }
  }
}

async function capturePixelFrameWithRetry<T>(
  contents: TabContents,
  capture: () => Promise<T>,
  deadline: number,
  createTimeoutError: () => Error = () => new ScreenshotNoFrameError(),
): Promise<T> {
  while (Date.now() < deadline) {
    try {
      contents.invalidate();
      return await withPixelCaptureTimeout(capture(), deadline - Date.now(), createTimeoutError);
    } catch (error) {
      if (isScreenshotNoFrameError(error)) {
        throw error;
      }
      if (!isKnownNoFrameCaptureError(error)) {
        throw error;
      }
      await delay(Math.min(PIXEL_CAPTURE_RETRY_INTERVAL_MS, Math.max(0, deadline - Date.now())));
    }
  }
  throw createTimeoutError();
}

function isKnownNoFrameCaptureError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("UnknownVizError") ||
    message.includes("No frame") ||
    message.includes("no painted frame")
  );
}

async function waitForPaint(
  contents: TabContents,
  deadline: number,
  createTimeoutError: () => Error = () => new ScreenshotNoFrameError(),
): Promise<void> {
  // A hidden page may have unpainted DOM updates. The first animation callback
  // precedes paint; the next frame ensures capture cannot reuse the old surface.
  await withPixelCaptureTimeout(
    contents.executeJavaScript(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))",
    ),
    deadline - Date.now(),
    createTimeoutError,
  );
}

async function runPaintedPixelCapture<T>(
  contents: TabContents,
  capture: (cancellation: {
    signal: AbortSignal;
    registerRestore: (restore: () => Promise<void>) => void;
  }) => Promise<T>,
  options?: { timeoutMs?: number; createTimeoutError?: () => Error },
): Promise<T> {
  return runSerializedPixelCapture(() =>
    contents.withFrameProduction(async () => {
      const deadline = Date.now() + (options?.timeoutMs ?? PIXEL_CAPTURE_TIMEOUT_MS);
      const controller = new AbortController();
      let restore: (() => Promise<void>) | null = null;
      const cancellation = {
        signal: controller.signal,
        registerRestore: (nextRestore: () => Promise<void>) => {
          restore = nextRestore;
        },
      };
      try {
        await waitForPaint(contents, deadline, options?.createTimeoutError);
        return await capturePixelFrameWithRetry(
          contents,
          () => capture(cancellation),
          deadline,
          options?.createTimeoutError,
        );
      } catch (error) {
        controller.abort();
        await restoreWithTimeout(restore);
        throw error;
      }
    }),
  );
}

async function restoreWithTimeout(restore: (() => Promise<void>) | null): Promise<void> {
  if (!restore) {
    return;
  }
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      restore().catch(() => {}),
      new Promise<void>((resolve) => {
        timeoutId = setTimeout(resolve, FULL_PAGE_RESTORE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

async function capturePaintedViewport(contents: TabContents): Promise<TabImage> {
  return runSerializedPixelCapture(() =>
    contents.withFrameProduction(async () => {
      const deadline = Date.now() + PIXEL_CAPTURE_TIMEOUT_MS;
      const controller = new AbortController();
      try {
        await waitForPaint(contents, deadline);
        contents.invalidate();
        return await withPixelCaptureTimeout(
          contents.captureFrame(controller.signal),
          deadline - Date.now(),
        );
      } finally {
        controller.abort();
      }
    }),
  );
}

function tabInfoFromContents(
  browserId: string,
  contents: TabContents,
  activeBrowserId: string | null,
  workspaceId: string | null,
) {
  return {
    browserId,
    ...(workspaceId ? { workspaceId } : {}),
    url: contents.getURL(),
    title: contents.getTitle(),
    isActive: activeBrowserId === browserId,
    isLoading: contents.isLoading(),
    canGoBack: contents.canGoBack(),
    canGoForward: contents.canGoForward(),
  };
}

export function executeAutomationCommand(
  request: BrowserAutomationExecuteRequest,
  registry: BrowserRegistry,
  context: AutomationExecutionContext,
  options?: { snapshotEngine?: BrowserSnapshotEngine },
): AutomationCommandPayload | Promise<AutomationCommandPayload> {
  const { requestId, command } = request;
  const serverId = context.serverId.trim();
  const workspaceId = request.workspaceId?.trim();
  if (!serverId || !workspaceId) {
    return fail(
      requestId,
      "browser_denied",
      "Browser automation requires a server and workspace context.",
    );
  }
  const scope: BrowserWorkspaceScope = { serverId, workspaceId };
  const snapshotEngine = options?.snapshotEngine ?? defaultSnapshotEngine;
  const handler = commandHandlers[command.command];

  return handler({
    request,
    command,
    requestId,
    scope,
    uploadRoot: context.uploadRoot,
    registry,
    snapshotEngine,
  });
}

interface CommandHandlerContext {
  request: BrowserAutomationExecuteRequest;
  command: BrowserAutomationCommand;
  requestId: string;
  scope: BrowserWorkspaceScope;
  uploadRoot: string | null;
  registry: BrowserRegistry;
  snapshotEngine: BrowserSnapshotEngine;
}

type CommandHandler = (
  context: CommandHandlerContext,
) => AutomationCommandPayload | Promise<AutomationCommandPayload>;

const commandHandlers: Record<BrowserAutomationCommand["command"], CommandHandler> = {
  list_tabs: ({ requestId, scope, registry }) => executeListTabs(requestId, scope, registry),
  new_tab: ({ requestId }) =>
    fail(requestId, "browser_unsupported", "browser_new_tab is handled by the app runtime."),
  snapshot: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const snapshotCommand = command as Extract<BrowserAutomationCommand, { command: "snapshot" }>;
    return executeSnapshot(
      requestId,
      scope,
      snapshotCommand.args.browserId,
      registry,
      snapshotEngine,
    );
  },
  click: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const clickCommand = command as Extract<BrowserAutomationCommand, { command: "click" }>;
    return executeClick(
      requestId,
      scope,
      clickCommand.args.browserId,
      clickCommand.args.ref,
      {
        button: clickCommand.args.button,
        doubleClick: clickCommand.args.doubleClick,
        modifiers: clickCommand.args.modifiers,
      },
      registry,
      snapshotEngine,
    );
  },
  fill: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const fillCommand = command as Extract<BrowserAutomationCommand, { command: "fill" }>;
    return executeFill(
      requestId,
      scope,
      fillCommand.args.browserId,
      fillCommand.args.ref,
      fillCommand.args.value,
      registry,
      snapshotEngine,
    );
  },
  wait: ({ command, requestId, scope, registry }) => {
    const waitCommand = command as Extract<BrowserAutomationCommand, { command: "wait" }>;
    return executeWait(
      requestId,
      scope,
      waitCommand.args.browserId,
      {
        text: waitCommand.args.text,
        url: waitCommand.args.url,
        timeoutMs: waitCommand.args.timeoutMs,
      },
      registry,
    );
  },
  type: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const typeCommand = command as Extract<BrowserAutomationCommand, { command: "type" }>;
    return executeType(
      requestId,
      scope,
      typeCommand.args.browserId,
      typeCommand.args.ref,
      typeCommand.args.text,
      registry,
      snapshotEngine,
    );
  },
  keypress: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const keypressCommand = command as Extract<BrowserAutomationCommand, { command: "keypress" }>;
    return executeKeypress(
      requestId,
      scope,
      keypressCommand.args.browserId,
      keypressCommand.args.ref,
      keypressCommand.args.key,
      registry,
      snapshotEngine,
    );
  },
  navigate: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const navigateCommand = command as Extract<BrowserAutomationCommand, { command: "navigate" }>;
    return executeNavigate(
      requestId,
      scope,
      navigateCommand.args.browserId,
      navigateCommand.args.url,
      registry,
      snapshotEngine,
    );
  },
  back: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const backCommand = command as Extract<BrowserAutomationCommand, { command: "back" }>;
    return executeNavigationAction(
      requestId,
      scope,
      backCommand.args.browserId,
      "back",
      registry,
      snapshotEngine,
    );
  },
  forward: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const forwardCommand = command as Extract<BrowserAutomationCommand, { command: "forward" }>;
    return executeNavigationAction(
      requestId,
      scope,
      forwardCommand.args.browserId,
      "forward",
      registry,
      snapshotEngine,
    );
  },
  reload: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const reloadCommand = command as Extract<BrowserAutomationCommand, { command: "reload" }>;
    return executeNavigationAction(
      requestId,
      scope,
      reloadCommand.args.browserId,
      "reload",
      registry,
      snapshotEngine,
    );
  },
  screenshot: ({ command, requestId, scope, registry }) => {
    const screenshotCommand = command as Extract<
      BrowserAutomationCommand,
      { command: "screenshot" }
    >;
    return executeScreenshot(
      requestId,
      scope,
      screenshotCommand.args.browserId,
      screenshotCommand.args.fullPage,
      registry,
    );
  },
  upload: ({ request, command, requestId, scope, uploadRoot, registry, snapshotEngine }) => {
    const uploadCommand = command as Extract<BrowserAutomationCommand, { command: "upload" }>;
    return executeUpload(
      requestId,
      request.cwd,
      uploadRoot,
      scope,
      uploadCommand.args.browserId,
      { ref: uploadCommand.args.ref, filePaths: uploadCommand.args.filePaths },
      registry,
      snapshotEngine,
    );
  },
  select: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const selectCommand = command as Extract<BrowserAutomationCommand, { command: "select" }>;
    return executeSelect(
      requestId,
      scope,
      selectCommand.args.browserId,
      selectCommand.args.ref,
      selectCommand.args.value,
      registry,
      snapshotEngine,
    );
  },
  hover: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const hoverCommand = command as Extract<BrowserAutomationCommand, { command: "hover" }>;
    return executeHover(
      requestId,
      scope,
      hoverCommand.args.browserId,
      hoverCommand.args.ref,
      registry,
      snapshotEngine,
    );
  },
  drag: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const dragCommand = command as Extract<BrowserAutomationCommand, { command: "drag" }>;
    return executeDrag(
      requestId,
      scope,
      dragCommand.args.browserId,
      dragCommand.args.sourceRef,
      dragCommand.args.targetRef,
      registry,
      snapshotEngine,
    );
  },
  logs: ({ command, requestId, scope, registry }) => {
    const logsCommand = command as Extract<BrowserAutomationCommand, { command: "logs" }>;
    return executeLogs(
      requestId,
      scope,
      logsCommand.args.browserId,
      logsCommand.args.maxEntries,
      registry,
    );
  },
  evaluate: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const evaluateCommand = command as Extract<BrowserAutomationCommand, { command: "evaluate" }>;
    return executeEvaluate(
      requestId,
      scope,
      evaluateCommand.args.browserId,
      evaluateCommand.args.function,
      evaluateCommand.args.ref,
      registry,
      snapshotEngine,
    );
  },
  scroll: ({ command, requestId, scope, registry, snapshotEngine }) => {
    const scrollCommand = command as Extract<BrowserAutomationCommand, { command: "scroll" }>;
    return executeScroll(
      requestId,
      scope,
      scrollCommand.args.browserId,
      scrollCommand.args.ref,
      scrollCommand.args.deltaX,
      scrollCommand.args.deltaY,
      registry,
      snapshotEngine,
    );
  },
  resize: ({ requestId }) =>
    fail(requestId, "browser_unsupported", "browser_resize is handled by the app runtime."),
  close_tab: ({ requestId }) =>
    fail(requestId, "browser_unsupported", "browser_close_tab is handled by the app runtime."),
};

interface ResolvedTabTarget {
  browserId: string;
  contents: TabContents;
}

function executeListTabs(
  requestId: string,
  scope: BrowserWorkspaceScope,
  registry: BrowserRegistry,
): AutomationCommandPayload {
  const browserIds = registry.listRegisteredBrowserIdsForWorkspace(scope);
  const activeBrowserId = registry.getWorkspaceActiveBrowserId(scope);
  const tabs: Array<ReturnType<typeof tabInfoFromContents>> = [];

  for (const browserId of browserIds) {
    const contents = registry.getTabContents(browserId);
    if (contents && !contents.isDestroyed()) {
      tabs.push(
        tabInfoFromContents(
          browserId,
          contents,
          activeBrowserId,
          registry.getBrowserScope(browserId)?.workspaceId ?? null,
        ),
      );
    }
  }

  return { requestId, ok: true, result: { command: "list_tabs", tabs } };
}

async function executeSnapshot(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({
    requestId,
    scope,
    browserId,
    registry,
  });
  if ("ok" in target) {
    return target;
  }

  return withDialogCapture(target.contents, async () => {
    const snapshot = await snapshotEngine.snapshot({
      browserId: target.browserId,
      page: target.contents,
    });
    const workspaceId = registry.getBrowserScope(target.browserId)?.workspaceId;

    return {
      requestId,
      ok: true,
      result: {
        command: "snapshot",
        browserId: target.browserId,
        ...(workspaceId ? { workspaceId } : {}),
        url: target.contents.getURL(),
        title: target.contents.getTitle(),
        ...snapshot,
      },
    };
  });
}

async function executeClick(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  ref: string,
  options: ClickInputOptions,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    if (!target.contents.sendDebugCommand) {
      return fail(requestId, "browser_unsupported", "browser_click requires trusted browser input");
    }
    const elementExpression = snapshotEngine.runtimeElementExpression({
      browserId: target.browserId,
      ref,
    });
    if (typeof elementExpression !== "string") {
      return staleRefFailure(requestId, ref);
    }
    const actionable = await waitForActionableTarget({
      page: target.contents,
      elementExpression,
    });
    if (!actionable.ok) {
      return actionabilityFailure(requestId, ref, actionable);
    }
    const guarded = await withPointerFocusGuard(requestId, target.contents, () =>
      dispatchTrustedClick(cdpSender(target.contents), actionable.target.point, options),
    );
    if (!guarded.ok) {
      return guarded.failure;
    }
    return {
      requestId,
      ok: true,
      result: {
        command: "click",
        browserId: target.browserId,
        ref,
        x: actionable.target.point.x,
        y: actionable.target.point.y,
      },
    };
  });
}

async function executeFill(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  ref: string,
  value: string,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    const result = await snapshotEngine.fill({
      browserId: target.browserId,
      page: target.contents,
      ref,
      value,
    });
    if (!result.ok) {
      return staleRefFailure(requestId, ref);
    }
    return { requestId, ok: true, result: { command: "fill", browserId: target.browserId, ref } };
  });
}

async function executeSelect(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  ref: string,
  value: string,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    const result = await snapshotEngine.select({
      browserId: target.browserId,
      page: target.contents,
      ref,
      value,
    });
    if (!result.ok) {
      return staleRefFailure(requestId, ref);
    }
    return {
      requestId,
      ok: true,
      result: { command: "select", browserId: target.browserId, ref, value },
    };
  });
}

async function executeHover(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  ref: string,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    if (!target.contents.sendDebugCommand) {
      return fail(requestId, "browser_unsupported", "browser_hover requires trusted browser input");
    }
    const elementExpression = snapshotEngine.runtimeElementExpression({
      browserId: target.browserId,
      ref,
    });
    if (typeof elementExpression !== "string") {
      return staleRefFailure(requestId, ref);
    }
    const actionable = await waitForActionableTarget({
      page: target.contents,
      elementExpression,
    });
    if (!actionable.ok) {
      return actionabilityFailure(requestId, ref, actionable);
    }
    await dispatchTrustedHover(cdpSender(target.contents), actionable.target.point);
    return {
      requestId,
      ok: true,
      result: {
        command: "hover",
        browserId: target.browserId,
        ref,
        x: actionable.target.point.x,
        y: actionable.target.point.y,
      },
    };
  });
}

async function executeDrag(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  sourceRef: string,
  targetRef: string,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    if (!target.contents.sendDebugCommand) {
      return fail(requestId, "browser_unsupported", "browser_drag requires trusted browser input");
    }
    const sourceExpression = snapshotEngine.runtimeElementExpression({
      browserId: target.browserId,
      ref: sourceRef,
    });
    const targetExpression = snapshotEngine.runtimeElementExpression({
      browserId: target.browserId,
      ref: targetRef,
    });
    if (typeof sourceExpression !== "string" || typeof targetExpression !== "string") {
      return staleRefFailure(requestId, `${sourceRef}/${targetRef}`);
    }
    const source = await waitForActionableTarget({
      page: target.contents,
      elementExpression: sourceExpression,
    });
    if (!source.ok) {
      return actionabilityFailure(requestId, sourceRef, source);
    }
    const dropTarget = await waitForActionableTarget({
      page: target.contents,
      elementExpression: targetExpression,
    });
    if (!dropTarget.ok) {
      return actionabilityFailure(requestId, targetRef, dropTarget);
    }
    const guarded = await withPointerFocusGuard(requestId, target.contents, () =>
      dispatchTrustedDrag(cdpSender(target.contents), source.target.point, dropTarget.target.point),
    );
    if (!guarded.ok) {
      return guarded.failure;
    }
    return {
      requestId,
      ok: true,
      result: {
        command: "drag",
        browserId: target.browserId,
        sourceRef,
        targetRef,
        sourceX: source.target.point.x,
        sourceY: source.target.point.y,
        targetX: dropTarget.target.point.x,
        targetY: dropTarget.target.point.y,
      },
    };
  });
}

async function executeLogs(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  maxEntries: number,
  registry: BrowserRegistry,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    const consoleMessages = target.contents.getConsoleMessages?.() ?? [];
    const networkEntries = parseNetworkEntries(
      await target.contents.executeJavaScript(NETWORK_PERFORMANCE_SCRIPT),
    );
    return {
      requestId,
      ok: true,
      result: {
        command: "logs",
        browserId: target.browserId,
        console: consoleMessages.slice(-maxEntries),
        network: networkEntries.slice(-maxEntries),
      },
    };
  });
}

async function executeEvaluate(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  functionSource: string,
  ref: string | undefined,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    let elementExpression: string | undefined;
    if (ref) {
      const expression = snapshotEngine.runtimeElementExpression({
        browserId: target.browserId,
        ref,
      });
      if (typeof expression !== "string") {
        return staleRefFailure(requestId, ref);
      }
      elementExpression = expression;
    }

    const syntaxError = functionSyntaxError(functionSource);
    if (syntaxError !== null) {
      return fail(requestId, "browser_unknown_error", capEvaluateErrorMessage(syntaxError));
    }

    let rawResult: unknown;
    try {
      rawResult = await target.contents.executeJavaScript(
        buildEvaluateScript(functionSource, elementExpression),
      );
    } catch (error) {
      return fail(requestId, "browser_unknown_error", evaluateErrorMessage(error));
    }

    const result = readEvaluateScriptResult(rawResult);
    if (result.status === "stale_ref") {
      return staleRefFailure(requestId, ref ?? "unknown");
    }
    if (result.status === "error") {
      return fail(requestId, "browser_unknown_error", capEvaluateErrorMessage(result.message));
    }

    const capped = capEvaluateResultJson(result.resultJson);
    return {
      requestId,
      ok: true,
      result: {
        command: "evaluate",
        browserId: target.browserId,
        resultJson: capped.resultJson,
        truncated: result.truncated || capped.truncated,
      },
    };
  });
}

async function executeScroll(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  ref: string | undefined,
  deltaX: number,
  deltaY: number,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    if (!target.contents.sendDebugCommand) {
      return fail(
        requestId,
        "browser_unsupported",
        "browser_scroll requires trusted browser input",
      );
    }

    let point: { x: number; y: number };
    if (ref) {
      const elementExpression = snapshotEngine.runtimeElementExpression({
        browserId: target.browserId,
        ref,
      });
      if (typeof elementExpression !== "string") {
        return staleRefFailure(requestId, ref);
      }
      const actionable = await waitForActionableTarget({
        page: target.contents,
        elementExpression,
      });
      if (!actionable.ok) {
        return actionabilityFailure(requestId, ref, actionable);
      }
      point = actionable.target.point;
    } else {
      point = await readViewportCenter(target.contents);
    }

    await dispatchTrustedScroll(cdpSender(target.contents), point, deltaX, deltaY);
    return {
      requestId,
      ok: true,
      result: {
        command: "scroll",
        browserId: target.browserId,
        ...(ref ? { ref } : {}),
        deltaX,
        deltaY,
        x: point.x,
        y: point.y,
      },
    };
  });
}

async function readViewportCenter(contents: TabContents): Promise<{ x: number; y: number }> {
  const value = await contents.executeJavaScript(
    "({ x: Math.max(0, (window.innerWidth || 1) / 2), y: Math.max(0, (window.innerHeight || 1) / 2) })",
  );
  if (!value || typeof value !== "object") {
    return { x: 0, y: 0 };
  }
  const record = value as Record<string, unknown>;
  return {
    x: readNumber(record.x) ?? 0,
    y: readNumber(record.y) ?? 0,
  };
}

function staleRefFailure(requestId: string, ref: string): FailurePayload {
  return fail(
    requestId,
    "browser_stale_ref",
    `Browser element reference ${ref} is stale. Take a new snapshot and try again.`,
  );
}

function actionabilityFailure(
  requestId: string,
  ref: string,
  result: Exclude<ActionabilityResult, { ok: true }>,
): FailurePayload {
  if (result.reason === "stale_ref") {
    return staleRefFailure(requestId, ref);
  }
  return fail(
    requestId,
    "browser_timeout",
    `Timed out waiting for browser element ${ref} to become actionable.`,
    true,
  );
}

function cdpSender(contents: TabContents): NonNullable<TabContents["sendDebugCommand"]> {
  return contents.sendDebugCommand?.bind(contents) as NonNullable<TabContents["sendDebugCommand"]>;
}

async function enablePageFocusEmulation(contents: TabContents): Promise<void> {
  if (!contents.sendDebugCommand) {
    return;
  }
  // Suppress guest blur so restoring host focus does not close page menus; failure is tolerable.
  await contents
    .sendDebugCommand("Emulation.setFocusEmulationEnabled", { enabled: true })
    .catch(() => undefined);
}

async function withPointerFocusGuard<T>(
  requestId: string,
  contents: TabContents,
  task: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; failure: FailurePayload }> {
  const guard = contents.guardPointerFocus ? await contents.guardPointerFocus() : null;
  if (guard?.status === "composing") {
    return {
      ok: false,
      failure: fail(
        requestId,
        "browser_denied",
        "The user is typing with an input method, so pointer input was not sent. Retry in a moment.",
        true,
      ),
    };
  }
  if (guard?.status === "unavailable") {
    return {
      ok: false,
      failure: fail(
        requestId,
        "browser_timeout",
        "Could not protect keyboard focus before pointer input. Retry in a moment.",
        true,
      ),
    };
  }
  try {
    await enablePageFocusEmulation(contents);
    return { ok: true, value: await task() };
  } finally {
    guard?.release();
  }
}

async function executeWait(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  condition: { text?: string; url?: string; timeoutMs?: number },
  registry: BrowserRegistry,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    if (!condition.text && !condition.url) {
      return fail(requestId, "browser_unsupported", "browser_wait requires text or url");
    }

    const timeoutMs = condition.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    do {
      if (condition.url && target.contents.getURL().includes(condition.url)) {
        return {
          requestId,
          ok: true,
          result: { command: "wait", browserId: target.browserId, matched: "url" },
        };
      }
      if (condition.text) {
        const pageText = await target.contents.executeJavaScript("document.body.innerText || ''");
        if (typeof pageText === "string" && pageText.includes(condition.text)) {
          return {
            requestId,
            ok: true,
            result: { command: "wait", browserId: target.browserId, matched: "text" },
          };
        }
      }
      await delay(WAIT_POLL_INTERVAL_MS);
    } while (Date.now() < deadline);

    if (condition.text) {
      return fail(
        requestId,
        "browser_timeout",
        `Timed out waiting for browser text: ${condition.text}`,
        true,
      );
    }
    if (condition.url) {
      return fail(
        requestId,
        "browser_timeout",
        `Timed out waiting for browser URL: ${condition.url}`,
        true,
      );
    }
    return fail(requestId, "browser_unsupported", "browser_wait requires text or url");
  });
}

async function executeType(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  ref: string | undefined,
  text: string,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    let actionable: ActionabilityResult | null = null;
    if (ref) {
      const elementExpression = snapshotEngine.runtimeElementExpression({
        browserId: target.browserId,
        ref,
      });
      if (typeof elementExpression !== "string") {
        return staleRefFailure(requestId, ref);
      }
      actionable = await waitForActionableTarget({
        page: target.contents,
        elementExpression,
        editable: true,
      });
      if (!actionable.ok) {
        return actionabilityFailure(requestId, ref, actionable);
      }
      const focusOutcome = await focusElementForKeyboardInput(target.contents, elementExpression);
      if (focusOutcome === "stale_ref") {
        return staleRefFailure(requestId, ref);
      }
      if (focusOutcome === "not_focused") {
        return fail(
          requestId,
          "browser_timeout",
          `Browser element ${ref} did not accept focus for typing. Click it first and try again.`,
          true,
        );
      }
    }
    await target.contents.insertText(text);
    return {
      requestId,
      ok: true,
      result: {
        command: "type",
        browserId: target.browserId,
        ...(ref ? { ref } : {}),
        ...(actionable?.ok ? { x: actionable.target.point.x, y: actionable.target.point.y } : {}),
      },
    };
  });
}

async function executeKeypress(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  ref: string | undefined,
  key: string,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    let actionable: ActionabilityResult | null = null;
    if (ref) {
      const elementExpression = snapshotEngine.runtimeElementExpression({
        browserId: target.browserId,
        ref,
      });
      if (typeof elementExpression !== "string") {
        return staleRefFailure(requestId, ref);
      }
      actionable = await waitForActionableTarget({
        page: target.contents,
        elementExpression,
      });
      if (!actionable.ok) {
        return actionabilityFailure(requestId, ref, actionable);
      }
      const focusOutcome = await focusElementForKeyboardInput(target.contents, elementExpression);
      if (focusOutcome === "stale_ref") {
        return staleRefFailure(requestId, ref);
      }
    }
    dispatchTrustedKey((event) => target.contents.sendInputEvent(event), key);
    return {
      requestId,
      ok: true,
      result: {
        command: "keypress",
        browserId: target.browserId,
        key,
        ...(ref ? { ref } : {}),
        ...(actionable?.ok ? { x: actionable.target.point.x, y: actionable.target.point.y } : {}),
      },
    };
  });
}

async function executeNavigate(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  url: string,
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    if (!isAllowedPageUrl(url)) {
      return fail(
        requestId,
        "browser_denied",
        "Browser navigation only supports http and https URLs.",
      );
    }
    snapshotEngine.clearBrowser(browserId);
    await target.contents.loadURL(url);
    return {
      requestId,
      ok: true,
      result: { command: "navigate", browserId: target.browserId, url },
    };
  });
}

async function executeNavigationAction(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  action: "back" | "forward" | "reload",
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    if (action === "back") {
      if (!target.contents.canGoBack()) {
        return fail(requestId, "browser_denied", "There is nothing to go back to.");
      }
      snapshotEngine.clearBrowser(browserId);
      target.contents.goBack();
      return { requestId, ok: true, result: { command: "back", browserId: target.browserId } };
    }
    if (action === "forward") {
      if (!target.contents.canGoForward()) {
        return fail(requestId, "browser_denied", "There is nothing to go forward to.");
      }
      snapshotEngine.clearBrowser(browserId);
      target.contents.goForward();
      return { requestId, ok: true, result: { command: "forward", browserId: target.browserId } };
    }
    snapshotEngine.clearBrowser(browserId);
    target.contents.reload();
    return { requestId, ok: true, result: { command: "reload", browserId: target.browserId } };
  });
}

async function executeScreenshot(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  fullPage: boolean,
  registry: BrowserRegistry,
): Promise<AutomationCommandPayload> {
  if (fullPage) {
    return executeFullPageScreenshot(requestId, scope, browserId, registry);
  }

  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    let image: TabImage;
    try {
      image = await capturePaintedViewport(target.contents);
    } catch (error) {
      if (error instanceof BrowserTabClosedError) {
        return fail(requestId, "browser_tab_closed", `Browser tab ${browserId} has been closed`);
      }
      if (isScreenshotNoFrameError(error)) {
        return screenshotNoFrameFailure(requestId, error);
      }
      throw error;
    }
    const size = image.getSize();
    return {
      requestId,
      ok: true,
      result: {
        command: "screenshot",
        browserId: target.browserId,
        mimeType: "image/png",
        dataBase64: Buffer.from(image.toPNG()).toString("base64"),
        width: size.width,
        height: size.height,
      },
    };
  });
}

interface CdpRuntimeEvaluateResult {
  result?: {
    objectId?: string;
    subtype?: string;
  };
}

interface CdpDescribeNodeResult {
  node?: {
    backendNodeId?: number;
    nodeId?: number;
    nodeName?: string;
  };
}

async function executeFullPageScreenshot(
  requestId: string,
  scope: BrowserWorkspaceScope,
  browserId: string,
  registry: BrowserRegistry,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    const sendDebugCommand = target.contents.sendDebugCommand?.bind(target.contents);
    if (!sendDebugCommand) {
      return fail(requestId, "browser_unsupported", "browser_screenshot fullPage requires CDP");
    }
    let image: TabImage;
    try {
      image = await runPaintedPixelCapture(
        target.contents,
        (cancellation) =>
          captureFullPage(
            {
              executeJavaScript: (code) => target.contents.executeJavaScript(code),
              invalidate: () => target.contents.invalidate(),
              sendDebugCommand,
              createImageFromPng: (dataBase64) =>
                target.contents.decodePng(Buffer.from(dataBase64, "base64")),
              createImageFromBitmap: (bitmap, size) =>
                target.contents.createImageFromBitmap(bitmap, size),
            },
            {
              signal: cancellation.signal,
              onRestoreReady: cancellation.registerRestore,
            },
          ),
        {
          timeoutMs: FULL_PAGE_CAPTURE_TIMEOUT_MS,
          createTimeoutError: () => new FullPageCaptureTimeoutError(),
        },
      );
    } catch (error) {
      if (isScreenshotNoFrameError(error)) {
        return screenshotNoFrameFailure(requestId, error);
      }
      if (error instanceof FullPageCaptureUnsupportedError) {
        return fail(requestId, "browser_unsupported", error.message);
      }
      if (error instanceof FullPageCaptureTimeoutError) {
        return fail(requestId, "browser_timeout", error.message, true);
      }
      throw error;
    }
    const size = image.getSize();
    return {
      requestId,
      ok: true,
      result: {
        command: "screenshot",
        browserId: target.browserId,
        mimeType: "image/png",
        dataBase64: Buffer.from(image.toPNG()).toString("base64"),
        width: size.width,
        height: size.height,
      },
    };
  });
}

function isAllowedPageUrl(value: string): boolean {
  try {
    return ALLOWED_PAGE_URL_PROTOCOLS.has(new URL(value).protocol);
  } catch {
    return false;
  }
}

async function executeUpload(
  requestId: string,
  cwd: string | undefined,
  uploadRoot: string | null,
  scope: BrowserWorkspaceScope,
  browserId: string,
  input: { ref: string; filePaths: string[] },
  registry: BrowserRegistry,
  snapshotEngine: BrowserSnapshotEngine,
): Promise<AutomationCommandPayload> {
  const target = resolveTabTarget({ requestId, scope, browserId, registry });
  if ("ok" in target) {
    return target;
  }
  return withDialogCapture(target.contents, async () => {
    if (!uploadRoot) {
      return fail(
        requestId,
        "browser_unsupported",
        "browser_upload is only supported for local workspaces.",
      );
    }
    if (!target.contents.sendDebugCommand) {
      return fail(requestId, "browser_unsupported", "browser_upload requires CDP");
    }
    const expression = snapshotEngine.runtimeElementExpression({
      browserId: target.browserId,
      ref: input.ref,
    });
    if (typeof expression !== "string") {
      return staleRefFailure(requestId, input.ref);
    }
    const evaluated = (await target.contents.sendDebugCommand("Runtime.evaluate", {
      expression,
      objectGroup: "paseo-browser-automation",
      returnByValue: false,
    })) as CdpRuntimeEvaluateResult;
    const objectId = evaluated.result?.objectId;
    if (!objectId || evaluated.result?.subtype === "null") {
      return staleRefFailure(requestId, input.ref);
    }
    const described = (await target.contents.sendDebugCommand("DOM.describeNode", {
      objectId,
    })) as CdpDescribeNodeResult;
    const backendNodeId = described.node?.backendNodeId;
    if (typeof backendNodeId !== "number" || backendNodeId <= 0) {
      return staleRefFailure(requestId, input.ref);
    }
    const filePaths = resolveWorkspaceFilePaths(input.filePaths, uploadRoot, cwd);
    if (!filePaths) {
      return fail(
        requestId,
        "browser_unsupported",
        "browser_upload only accepts files inside the agent workspace.",
      );
    }

    await target.contents.sendDebugCommand("DOM.setFileInputFiles", {
      backendNodeId,
      files: filePaths,
    });
    return {
      requestId,
      ok: true,
      result: {
        command: "upload",
        browserId: target.browserId,
        ref: input.ref,
        filePaths,
      },
    };
  });
}

function resolveWorkspaceFilePaths(
  filePaths: string[],
  uploadRoot: string,
  cwd: string | undefined,
): string[] | null {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(uploadRoot);
    if (!statSync(canonicalRoot).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }

  let baseDir = canonicalRoot;
  const trimmedCwd = cwd?.trim();
  if (trimmedCwd) {
    try {
      const canonicalCwd = realpathSync(trimmedCwd);
      if (!isPathInsideDirectory(canonicalCwd, canonicalRoot)) {
        return null;
      }
      baseDir = canonicalCwd;
    } catch {
      return null;
    }
  }

  const resolvedPaths: string[] = [];
  for (const filePath of filePaths) {
    const candidate = isAbsolute(filePath) ? resolvePath(filePath) : resolvePath(baseDir, filePath);
    try {
      const canonicalPath = realpathSync(candidate);
      if (
        !isPathInsideDirectory(canonicalPath, canonicalRoot) ||
        !statSync(canonicalPath).isFile()
      ) {
        return null;
      }
      resolvedPaths.push(canonicalPath);
    } catch {
      return null;
    }
  }
  return resolvedPaths;
}

function isPathInsideDirectory(filePath: string, directory: string): boolean {
  const relativePath = relative(directory, filePath);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseNetworkEntries(value: unknown): BrowserAutomationNetworkLogEntry[] {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.flatMap((entry): BrowserAutomationNetworkLogEntry[] => {
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const record = entry as Record<string, unknown>;
    const url = readString(record.url);
    const startTime = readNumber(record.startTime);
    const duration = readNumber(record.duration);
    if (!url || startTime === null || duration === null) {
      return [];
    }
    return [
      {
        url,
        ...(readString(record.method) ? { method: readString(record.method) ?? undefined } : {}),
        ...(readNumber(record.status) !== null
          ? { status: readNumber(record.status) ?? undefined }
          : {}),
        ...(readString(record.type) ? { type: readString(record.type) ?? undefined } : {}),
        startTime,
        duration,
        ...(readNumber(record.transferSize) !== null
          ? { transferSize: readNumber(record.transferSize) ?? undefined }
          : {}),
      },
    ];
  });
}

type EvaluateScriptResult =
  | { status: "ok"; resultJson: string; truncated: boolean }
  | { status: "stale_ref" }
  | { status: "error"; message: string };

function readEvaluateScriptResult(value: unknown): EvaluateScriptResult {
  if (!value || typeof value !== "object") {
    return { status: "error", message: "Browser evaluate returned an invalid result." };
  }
  const record = value as Record<string, unknown>;
  if (record.ok === true && typeof record.resultJson === "string") {
    return { status: "ok", resultJson: record.resultJson, truncated: record.truncated === true };
  }
  if (record.staleRef === true) {
    return { status: "stale_ref" };
  }
  if (typeof record.error === "string") {
    return { status: "error", message: record.error };
  }
  return { status: "error", message: "Browser evaluate returned an invalid result." };
}

function capEvaluateResultJson(resultJson: string): { resultJson: string; truncated: boolean } {
  if (resultJson.length <= MAX_EVALUATE_RESULT_JSON_LENGTH) {
    return { resultJson, truncated: false };
  }
  return {
    resultJson: JSON.stringify(resultJson.slice(0, MAX_EVALUATE_RESULT_PREVIEW_LENGTH)),
    truncated: true,
  };
}

function evaluateErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return capEvaluateErrorMessage(message);
}

function capEvaluateErrorMessage(message: string): string {
  return message.length <= MAX_EVALUATE_ERROR_MESSAGE_LENGTH
    ? message
    : message.slice(0, MAX_EVALUATE_ERROR_MESSAGE_LENGTH);
}

/**
 * The syntax error in the agent's function, or null. It is compiled here because a script that
 * fails to compile in the page only reports "Script failed to execute", and a typo deserves the
 * compiler's own message. Compiling runs nothing.
 */
function functionSyntaxError(functionSource: string): string | null {
  try {
    void new Script(`(${functionSource})`);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * The page script that runs the agent's function and returns its result as bounded JSON.
 *
 * The function goes into the script as code, not as a string for the page to eval(): a page whose
 * Content Security Policy omits 'unsafe-eval' refuses eval() but still runs what the host injects.
 * The function-producing thunk is an argument defined outside the wrapper, so its names resolve
 * against the page's globals without capturing any wrapper parameters or locals.
 */
function buildEvaluateScript(
  functionSource: string,
  elementExpression: string | undefined,
): string {
  return String.raw`(async (readFunction) => {
    const __PASEO_BROWSER_EVALUATE__ = true;
    try {
      const userFunction = readFunction();
      if (typeof userFunction !== 'function') {
        throw new Error('browser_evaluate input must evaluate to a function.');
      }
      const args = [];
      ${
        elementExpression
          ? `const element = ${elementExpression};
      if (!element) return { staleRef: true };
      args.push(element);`
          : ""
      }
	      const value = await userFunction(...args);
	      const resultJson = JSON.stringify(value) ?? 'null';
	      if (resultJson.length <= ${MAX_EVALUATE_RESULT_JSON_LENGTH}) {
	        return { ok: true, resultJson, truncated: false };
	      }
	      return {
	        ok: true,
	        resultJson: JSON.stringify(resultJson.slice(0, ${MAX_EVALUATE_RESULT_PREVIEW_LENGTH})),
	        truncated: true
	      };
	    } catch (error) {
	      return { error: error instanceof Error ? error.message : String(error) };
	    }
	  })(() => (${functionSource}))`;
}

async function focusElementForKeyboardInput(
  contents: TabContents,
  elementExpression: string,
): Promise<"focused" | "not_focused" | "stale_ref"> {
  const result = await contents.executeJavaScript(String.raw`(() => {
    const element = ${elementExpression};
    if (!element || !element.isConnected) return { staleRef: true };
    if (typeof element.focus === 'function') {
      element.focus({ preventScroll: true });
    }
    const root = typeof element.getRootNode === 'function' ? element.getRootNode() : element.ownerDocument;
    const active = root && 'activeElement' in root ? root.activeElement : element.ownerDocument?.activeElement;
    const focused = Boolean(
      active &&
        (active === element ||
          (typeof element.contains === 'function' && element.contains(active))),
    );
    if (!focused) {
      return { focused: false };
    }
    const tagName = element.tagName ? element.tagName.toLowerCase() : '';
    const inputType = tagName === 'input'
      ? String(element.getAttribute('type') || 'text').toLowerCase()
      : '';
    const isTextInput =
      tagName === 'textarea' ||
      (tagName === 'input' &&
        !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(inputType));
    if (isTextInput && typeof element.setSelectionRange === 'function') {
      try {
        const end = typeof element.value === 'string' ? element.value.length : 0;
        element.setSelectionRange(end, end);
      } catch {
        // Input types such as email and number reject setSelectionRange.
      }
    } else if (element.isContentEditable === true) {
      const selection = element.ownerDocument?.defaultView?.getSelection?.();
      if (selection) {
        const range = element.ownerDocument.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    return { focused: true };
  })()`);
  if (!result || typeof result !== "object") {
    return "stale_ref";
  }
  const record = result as Record<string, unknown>;
  if (record.staleRef === true) {
    return "stale_ref";
  }
  return record.focused === true ? "focused" : "not_focused";
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const NETWORK_PERFORMANCE_SCRIPT = String.raw`(() => {
  const entries = performance.getEntriesByType('resource')
    .concat(performance.getEntriesByType('navigation'))
    .slice(-200)
    .map((entry) => ({
      url: entry.name,
      method: entry.initiatorType === 'navigation' ? 'GET' : undefined,
      type: entry.initiatorType,
      // 0 when the browser does not say (a cross-origin response without Timing-Allow-Origin).
      status: typeof entry.responseStatus === 'number' && entry.responseStatus > 0 ? entry.responseStatus : undefined,
      startTime: entry.startTime,
      duration: entry.duration,
      transferSize: typeof entry.transferSize === 'number' ? entry.transferSize : undefined,
    }));
  return JSON.stringify(entries);
})()`;

function resolveTabTarget(input: {
  requestId: string;
  scope: BrowserWorkspaceScope;
  browserId: string;
  registry: BrowserRegistry;
}): ResolvedTabTarget | FailurePayload {
  const { requestId, scope, browserId, registry } = input;
  const tabScope = registry.getBrowserScope(browserId);
  if (
    !tabScope ||
    tabScope.serverId !== scope.serverId ||
    tabScope.workspaceId !== scope.workspaceId
  ) {
    return fail(requestId, "browser_tab_not_found", `No browser tab found for ID: ${browserId}`);
  }

  const contents = registry.getTabContents(browserId);
  if (!contents) {
    return fail(requestId, "browser_tab_not_found", `No browser tab found for ID: ${browserId}`);
  }

  if (contents.isDestroyed()) {
    return fail(requestId, "browser_tab_closed", `Browser tab ${browserId} has been closed`);
  }

  return { browserId, contents };
}
