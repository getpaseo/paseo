import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { createContext, runInContext } from "node:vm";

import { describe, expect, test, vi } from "vitest";
import type {
  BrowserAutomationCommand,
  BrowserAutomationConsoleLogEntry,
  BrowserAutomationDialogEvent,
  BrowserAutomationExecuteRequest,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";
import type { BrowserWorkspaceScope } from "../browser-webviews/registry.js";
import { BrowserSnapshotEngine } from "./snapshot-engine.js";
import type {
  AutomationExecutionContext,
  BrowserRegistry,
  TabContents,
  TabImage,
} from "./service.js";
import { executeAutomationCommand } from "./service.js";
import type { IsolatedKeyboardInputEvent } from "./trusted-input.js";

const BROWSER_A = "11111111-1111-4111-8111-111111111111";
const BROWSER_B = "22222222-2222-4222-8222-222222222222";
const SERVER_A = "server-a";
const SERVER_B = "server-b";
const WORKSPACE_A = "workspace-a";
const WORKSPACE_B = "workspace-b";
const DEFAULT_CONTEXT: AutomationExecutionContext = { serverId: SERVER_A, uploadRoot: null };

class FakeImage implements TabImage {
  private readonly bitmap: Uint8Array;

  public constructor(
    private readonly bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
    private readonly size = { width: 640, height: 480 },
    alpha = 255,
    bitmap?: Uint8Array,
  ) {
    this.bitmap = bitmap ?? new Uint8Array([0, 0, 0, 0, 10, 20, 30, alpha]);
  }

  public toPNG(): Uint8Array {
    return this.bytes;
  }

  public getSize(): { width: number; height: number } {
    return this.size;
  }

  public toBitmap(): Uint8Array {
    return this.bitmap;
  }
}

const UNPAINTED_FULL_PAGE_PNG = "unpaintedPng";

function pagePngToken(
  kind: "tile" | "repeat",
  width: number,
  height: number,
  offset: number,
): string {
  return Buffer.from(`${kind}:${width}x${height}:${offset}`).toString("base64");
}

function pageImageFromToken(text: string): TabImage | null {
  const match = /^(tile|repeat):(\d+)x(\d+):(\d+)$/.exec(text);
  if (!match) return null;
  const width = Number(match[2]);
  const height = Number(match[3]);
  const offset = Number(match[4]);
  const bitmap = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const contentRow = match[1] === "tile" ? offset + row : row % offset;
    for (let column = 0; column < width; column += 1) {
      const index = (row * width + column) * 4;
      bitmap[index + 1] = contentRow >> 8;
      bitmap[index + 2] = contentRow & 0xff;
      bitmap[index + 3] = 255;
    }
  }
  return new FakeImage(bitmap, { width, height }, 255, bitmap);
}

function contentRowAt(bitmap: Uint8Array, width: number, y: number): number {
  const index = y * width * 4;
  return (bitmap[index + 1] << 8) | bitmap[index + 2];
}

class FakeTab implements TabContents {
  public withFrameProduction<T>(capture: () => Promise<T>): Promise<T> {
    return capture();
  }
  public readonly loadedUrls: string[] = [];
  public readonly scripts: string[] = [];
  public readonly actions: string[] = [];
  public readonly capturedViewports: AbortSignal[] = [];
  public readonly debugCommands: Array<{ command: string; params?: Record<string, unknown> }> = [];
  public readonly insertedText: string[] = [];
  public readonly inputEvents: IsolatedKeyboardInputEvent[] = [];
  private readonly captureStartWaiters: Array<() => void> = [];
  private readonly deferredCaptures: Array<(image: TabImage) => void> = [];

  public destroyed = false;
  public bodyText = "";
  public snapshotNodes: Array<{
    role: string;
    name: string;
    tagName: string;
    ref?: string;
    attributes?: string[];
    children?: unknown[];
  }> = [];
  public actionScriptResult: unknown = true;
  public evaluateScriptResult: unknown = { ok: true, resultJson: "null" };
  public evaluateScriptThrows = false;
  public evaluateScriptErrorMessage = "page failed";
  public rejectEditableActionability = false;
  public actionabilityResult: unknown = {
    ok: true,
    target: { point: { x: 40, y: 30 }, rect: { x: 20, y: 10, width: 40, height: 40 } },
  };
  public networkEntries: unknown[] = [];
  public consoleMessages: BrowserAutomationConsoleLogEntry[] = [];
  public dialogsToCapture: BrowserAutomationDialogEvent[] = [];
  public paintDelayMs = 0;
  public paintNeverResolves = false;
  public fullPagePaintHangsAt = 0;
  private paintWaitCount = 0;
  public captureNeverPaints = false;
  public captureThrows = false;
  public captureErrorMessage = "capture failed";
  public deferCaptures = false;
  public fullPageScreenshotThrows = false;
  public fullPageScreenshotErrorMessage = "UnknownVizError";
  public fullPageCaptureFailuresBeforeSuccess = 0;
  public fullPageUnpaintedCapturesBeforePainted = 0;
  public layoutMetrics = {
    cssLayoutViewport: { clientWidth: 390, clientHeight: 844 },
    cssContentSize: { width: 390, height: 1200 },
  };
  public pageViewport = { width: 100, height: 80 };
  public pageContentHeight = 0;
  public pageScrollY = 0;
  public pageScrollRefused = false;
  private pageRestoredScrollY = 0;
  public fullPageScreenshotData = "fullPagePng";
  public documentNodeId = 1;
  public queriedNodeId = 2;
  public canNavigateBack = true;
  public canNavigateForward = false;
  public keypressTargetEditable = false;
  public focusAcceptsTarget = true;
  public focusGuardMode: "none" | "ready" | "composing" | "unavailable" = "none";
  public focusGuardEvents: string[] = [];
  public failFocusEmulation = false;
  public failMousePress = false;

  public constructor(
    public readonly id: number,
    private readonly initialUrl: string,
    private readonly title: string,
  ) {}

  public getURL(): string {
    return this.loadedUrls.at(-1) ?? this.initialUrl;
  }

  public getTitle(): string {
    return this.title;
  }

  public canGoBack(): boolean {
    return this.canNavigateBack;
  }

  public canGoForward(): boolean {
    return this.canNavigateForward;
  }

  public isLoading(): boolean {
    return false;
  }

  public isDestroyed(): boolean {
    return this.destroyed;
  }

  private handlePageScript(code: string): { handled: boolean; value: unknown } {
    if (code.includes("scroll-snap-type: none")) {
      this.pageRestoredScrollY = this.pageScrollY;
      return {
        handled: true,
        value: {
          width: this.pageViewport.width,
          height: this.pageViewport.height,
          x: 0,
          y: this.pageScrollY,
        },
      };
    }
    if (code.includes("state.style.remove()")) {
      this.pageScrollY = this.pageRestoredScrollY;
      return { handled: true, value: true };
    }
    if (code.includes("entry.visibility")) {
      return { handled: true, value: true };
    }
    if (code.includes("scrollingElement.scrollTop = ") && !code.includes("state.scrollY")) {
      const requested = /scrollTop = (\d+)/.exec(code);
      if (!this.pageScrollRefused && requested) this.pageScrollY = Number(requested[1]);
      return { handled: true, value: { x: 0, y: this.pageScrollY } };
    }
    if (
      code.includes("return { x: scrollingElement.scrollLeft, y: scrollingElement.scrollTop };")
    ) {
      return { handled: true, value: { x: 0, y: this.pageScrollY } };
    }
    return { handled: false, value: undefined };
  }

  public async executeJavaScript(code: string): Promise<unknown> {
    this.scripts.push(code);
    if (code.includes("requestAnimationFrame")) {
      this.paintWaitCount += 1;
      if (this.paintNeverResolves) return new Promise<never>(() => {});
      if (this.fullPagePaintHangsAt === this.paintWaitCount) {
        return new Promise<never>(() => {});
      }
      if (this.paintDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.paintDelayMs));
      }
    }
    const pageScript = this.handlePageScript(code);
    if (pageScript.handled) return pageScript.value;
    if (code.includes("document.body.innerText")) {
      return this.bodyText;
    }
    if (code.includes("__PASEO_ARIA_SNAPSHOT__")) {
      return JSON.stringify(snapshotResult(this.snapshotNodes));
    }
    if (code.includes("Timed out waiting") || code.includes("performance.now()")) {
      if (this.rejectEditableActionability && code.includes("const requiresEditable = true")) {
        return { ok: false, reason: "timeout", detail: "not editable" };
      }
      return this.actionabilityResult;
    }
    if (code.includes("performance.getEntriesByType")) {
      return JSON.stringify(this.networkEntries);
    }
    if (code.includes("window.innerWidth") && code.includes("window.innerHeight")) {
      return { x: 640, y: 400 };
    }
    if (code.includes("element.focus({ preventScroll: true })")) {
      return { focused: this.focusAcceptsTarget, editable: this.keypressTargetEditable };
    }
    if (code.includes("__PASEO_BROWSER_EVALUATE__")) {
      if (this.evaluateScriptThrows) {
        throw new Error(this.evaluateScriptErrorMessage);
      }
      return this.evaluateScriptResult;
    }
    return this.actionScriptResult;
  }

  public async loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url);
  }

  public goBack(): void {
    this.actions.push("back");
  }

  public goForward(): void {
    this.actions.push("forward");
  }

  public reload(): void {
    this.actions.push("reload");
  }

  public async captureFrame(signal: AbortSignal): Promise<TabImage> {
    this.capturedViewports.push(signal);
    this.actions.push("capture");
    this.resolveCaptureStartWaiters();
    if (this.captureThrows) {
      throw new Error(this.captureErrorMessage);
    }
    if (this.captureNeverPaints) {
      return new Promise<never>(() => {});
    }
    if (this.deferCaptures) {
      return new Promise<TabImage>((resolve) => {
        this.deferredCaptures.push(resolve);
      });
    }
    return new FakeImage();
  }

  public invalidate(): void {
    this.actions.push("invalidate");
  }

  public decodePng(png: Uint8Array): TabImage {
    const pageImage = pageImageFromToken(Buffer.from(png).toString());
    if (pageImage) return pageImage;
    const unpainted = Buffer.from(png).equals(Buffer.from(UNPAINTED_FULL_PAGE_PNG, "base64"));
    if (unpainted && this.pageContentHeight > 0) {
      const { width, height } = this.pageViewport;
      return new FakeImage(png, { width, height }, 0, new Uint8Array(width * height * 4));
    }
    return new FakeImage(png, { width: 390, height: 1200 }, unpainted ? 0 : 255);
  }

  public createImageFromBitmap(
    bitmap: Uint8Array,
    size: { width: number; height: number },
  ): TabImage {
    return new FakeImage(bitmap, size, 255, bitmap);
  }

  public getConsoleMessages(): BrowserAutomationConsoleLogEntry[] {
    return this.consoleMessages;
  }

  public async captureDialogs<T>(
    task: () => Promise<T>,
  ): Promise<{ result: T; dialogs: BrowserAutomationDialogEvent[] }> {
    return { result: await task(), dialogs: this.dialogsToCapture };
  }

  public async sendDebugCommand(
    command: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    this.actions.push(`debug:${command}`);
    this.debugCommands.push({ command, ...(params ? { params } : {}) });
    if (command === "Emulation.setFocusEmulationEnabled" && this.failFocusEmulation) {
      throw new Error("Emulation domain unavailable");
    }
    if (
      command === "Input.dispatchMouseEvent" &&
      params?.type === "mousePressed" &&
      this.failMousePress
    ) {
      throw new Error("mousePressed failed");
    }
    if (command === "Page.getLayoutMetrics") {
      if (this.pageContentHeight > 0) {
        return {
          cssLayoutViewport: {
            clientWidth: this.pageViewport.width,
            clientHeight: this.pageViewport.height,
          },
          cssContentSize: { width: this.pageViewport.width, height: this.pageContentHeight },
        };
      }
      return this.layoutMetrics;
    }
    if (command === "Page.captureScreenshot") {
      if (this.fullPageCaptureFailuresBeforeSuccess > 0) {
        this.fullPageCaptureFailuresBeforeSuccess -= 1;
        throw new Error(this.fullPageScreenshotErrorMessage);
      }
      if (this.fullPageScreenshotThrows) {
        throw new Error(this.fullPageScreenshotErrorMessage);
      }
      if (this.fullPageUnpaintedCapturesBeforePainted > 0) {
        this.fullPageUnpaintedCapturesBeforePainted -= 1;
        return { data: UNPAINTED_FULL_PAGE_PNG };
      }
      if (this.pageContentHeight > 0) {
        if (params?.captureBeyondViewport === true) {
          // Electron repeats the painted viewport below the fold.
          return {
            data: pagePngToken(
              "repeat",
              this.pageViewport.width,
              this.pageContentHeight,
              this.pageViewport.height,
            ),
          };
        }
        return {
          data: pagePngToken(
            "tile",
            this.pageViewport.width,
            this.pageViewport.height,
            this.pageScrollY,
          ),
        };
      }
      return { data: this.fullPageScreenshotData };
    }
    if (command === "Runtime.evaluate") {
      return { result: { objectId: "object-1" } };
    }
    if (command === "DOM.describeNode") {
      return { node: { backendNodeId: this.queriedNodeId, nodeName: "INPUT" } };
    }
    return {};
  }

  public sendInputEvent(event: IsolatedKeyboardInputEvent): void {
    this.inputEvents.push(event);
  }

  public async insertText(text: string): Promise<void> {
    this.insertedText.push(text);
  }

  public async guardPointerFocus() {
    if (this.focusGuardMode === "none" || this.focusGuardMode === "ready") {
      this.focusGuardEvents.push("acquire");
      return {
        status: "ready" as const,
        release: () => {
          this.focusGuardEvents.push("release");
        },
      };
    }
    if (this.focusGuardMode === "composing") {
      this.focusGuardEvents.push("composing");
      return { status: "composing" as const };
    }
    this.focusGuardEvents.push("unavailable");
    return { status: "unavailable" as const };
  }

  public waitForCaptureStart(count: number): Promise<void> {
    if (this.capturedViewports.length >= count) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.captureStartWaiters.push(() => {
        if (this.capturedViewports.length >= count) {
          resolve();
        }
      });
    });
  }

  public finishNextCapture(): void {
    const resolve = this.deferredCaptures.shift();
    if (!resolve) {
      throw new Error("No deferred capture is waiting");
    }
    resolve(new FakeImage());
  }

  private resolveCaptureStartWaiters(): void {
    for (const waiter of this.captureStartWaiters.splice(0)) {
      waiter();
    }
  }
}

class FakeRegistry implements BrowserRegistry {
  private readonly tabs = new Map<string, { scope: BrowserWorkspaceScope; tab: FakeTab }>();
  private readonly activeBrowserIdsByScope = new Map<string, string>();

  public register(
    browserId: string,
    workspaceId: string,
    tab: FakeTab,
    serverId: string = SERVER_A,
  ): void {
    this.tabs.set(browserId, { scope: { serverId, workspaceId }, tab });
  }

  public setActiveBrowser(
    workspaceId: string,
    browserId: string,
    serverId: string = SERVER_A,
  ): void {
    this.activeBrowserIdsByScope.set(this.scopeKey({ serverId, workspaceId }), browserId);
  }

  public listRegisteredBrowserIdsForWorkspace(scope: BrowserWorkspaceScope): string[] {
    return Array.from(this.tabs.entries())
      .filter(
        ([, entry]) =>
          entry.scope.serverId === scope.serverId && entry.scope.workspaceId === scope.workspaceId,
      )
      .map(([browserId]) => browserId);
  }

  public getTabContents(browserId: string): TabContents | null {
    return this.tabs.get(browserId)?.tab ?? null;
  }

  public getBrowserScope(browserId: string): BrowserWorkspaceScope | null {
    return this.tabs.get(browserId)?.scope ?? null;
  }

  public getWorkspaceActiveBrowserId(scope: BrowserWorkspaceScope): string | null {
    return this.activeBrowserIdsByScope.get(this.scopeKey(scope)) ?? null;
  }

  private scopeKey(scope: BrowserWorkspaceScope): string {
    return JSON.stringify([scope.serverId, scope.workspaceId]);
  }
}

class BrowserAutomationHarness {
  public readonly registry = new FakeRegistry();
  public readonly snapshotEngine = new BrowserSnapshotEngine();
  public readonly tab = new FakeTab(1, "https://a.test/form", "Fixture");

  public constructor() {
    this.registry.register(BROWSER_A, WORKSPACE_A, this.tab, SERVER_A);
    this.registry.setActiveBrowser(WORKSPACE_A, BROWSER_A, SERVER_A);
  }

  public async execute(
    command: BrowserAutomationCommand,
    input: {
      requestId?: string;
      workspaceId?: string;
      cwd?: string;
      serverId?: string;
      uploadRoot?: string | null;
    } = {},
  ) {
    return executeAutomationCommand(
      automationRequest(command, input),
      this.registry,
      {
        serverId: input.serverId ?? SERVER_A,
        uploadRoot: input.uploadRoot ?? null,
      },
      { snapshotEngine: this.snapshotEngine },
    );
  }

  public async snapshot() {
    return this.execute({
      command: "snapshot",
      args: { browserId: BROWSER_A },
    });
  }
}

function automationRequest(
  command: BrowserAutomationCommand,
  input: { requestId?: string; workspaceId?: string; cwd?: string } = {},
): BrowserAutomationExecuteRequest {
  const workspaceFields: { workspaceId?: string } = {};
  if (input.workspaceId === undefined) {
    workspaceFields.workspaceId = WORKSPACE_A;
  } else if (input.workspaceId) {
    workspaceFields.workspaceId = input.workspaceId;
  }
  return {
    type: "browser.automation.execute.request",
    requestId: input.requestId ?? `req-${command.command}`,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...workspaceFields,
    command,
  };
}

function formElements() {
  return [
    {
      role: "textbox",
      tagName: "input",
      name: "Name",
      ref: "@e1",
    },
    {
      role: "checkbox",
      tagName: "input",
      name: "Agree",
      ref: "@e2",
      attributes: ["checked=false"],
    },
    {
      role: "combobox",
      tagName: "select",
      name: "Country",
      ref: "@e3",
    },
    {
      role: "button",
      tagName: "button",
      name: "Source",
      ref: "@e4",
    },
    {
      role: "button",
      tagName: "button",
      name: "Target",
      ref: "@e5",
    },
  ];
}

function snapshotResult(nodes: FakeTab["snapshotNodes"]) {
  const refs = nodes.flatMap((node) =>
    node.ref
      ? [
          {
            ref: node.ref,
            fingerprint: {
              role: node.role,
              name: node.name,
              tagName: node.tagName,
              type: "",
              ariaLabel: "",
            },
          },
        ]
      : [],
  );
  return {
    marker: "__PASEO_ARIA_SNAPSHOT__",
    root: {
      kind: "role",
      role: "document",
      name: "Fixture",
      tagName: "document",
      attributes: [],
      children: nodes.map((node) => ({
        kind: "role",
        role: node.role,
        name: node.name,
        tagName: node.tagName,
        attributes: node.attributes ?? [],
        ...(node.ref
          ? { ref: node.ref, fingerprint: refs.find((ref) => ref.ref === node.ref)?.fingerprint }
          : {}),
        children: node.children ?? [],
      })),
    },
    refs,
    truncated: false,
    stats: {
      nodeCount: nodes.length + 1,
      refCount: refs.length,
      textLength: 0,
      iframeCount: 0,
      maxDepth: 1,
    },
  };
}

function containsScript(tab: FakeTab, ...parts: string[]): boolean {
  return tab.scripts.some((script) => parts.every((part) => script.includes(part)));
}

/**
 * A browser whose tab runs the network script the host injects against `performance`, the way a
 * page runs it, so the test sees what the script reads from Chromium's timing entries.
 */
function browserWithTimingEntries(entries: { resource: unknown[]; navigation: unknown[] }) {
  const browser = new BrowserAutomationHarness();
  const fakeAnswer = browser.tab.executeJavaScript.bind(browser.tab);
  const page = createContext({
    performance: {
      getEntriesByType: (type: string) =>
        type === "navigation" ? entries.navigation : entries.resource,
    },
  });
  browser.tab.executeJavaScript = async (script: string) =>
    script.includes("performance.getEntriesByType")
      ? runInContext(script, page)
      : fakeAnswer(script);
  return browser;
}

/**
 * Runs the script the host injects into a page the way Chromium runs it on a page whose Content
 * Security Policy omits 'unsafe-eval': injected code runs, but code in the page cannot turn a
 * string into code (eval, new Function). Node's vm refuses string code generation the same way.
 */
function pageRunningInjectedScripts(input: {
  allowEval: boolean;
  globals?: Record<string, unknown>;
}) {
  const page = createContext(
    { document: { title: "Fixture" }, ...input.globals },
    { codeGeneration: { strings: input.allowEval, wasm: input.allowEval } },
  );
  return (script: string): unknown => runInContext(script, page);
}

/** A browser whose tab runs the evaluate script in `page`; its other scripts keep the fake answers. */
function browserEvaluatingIn(page: (script: string) => unknown) {
  const browser = new BrowserAutomationHarness();
  const fakeAnswer = browser.tab.executeJavaScript.bind(browser.tab);
  browser.tab.executeJavaScript = async (script: string) => {
    if (!script.includes("__PASEO_BROWSER_EVALUATE__")) return fakeAnswer(script);
    browser.tab.scripts.push(script);
    return page(script);
  };
  return browser;
}

function requireSnapshotRefs(result: Awaited<ReturnType<BrowserAutomationHarness["snapshot"]>>) {
  expect(result).toEqual({
    requestId: "req-snapshot",
    ok: true,
    result: {
      command: "snapshot",
      browserId: BROWSER_A,
      workspaceId: WORKSPACE_A,
      url: "https://a.test/form",
      title: "Fixture",
      format: "aria-yaml",
      snapshot: [
        '- document "Fixture"',
        '  - textbox "Name" [ref=@e1]',
        '  - checkbox "Agree" [checked=false ref=@e2]',
        '  - combobox "Country" [ref=@e3]',
        '  - button "Source" [ref=@e4]',
        '  - button "Target" [ref=@e5]',
      ].join("\n"),
      truncated: false,
      stats: { nodeCount: 6, refCount: 5, textLength: 187, iframeCount: 0, maxDepth: 1 },
    },
  });
}

describe("executeAutomationCommand", () => {
  test.each([
    {
      label: "list_tabs",
      command: { command: "list_tabs", args: {} } as BrowserAutomationCommand,
    },
    {
      label: "snapshot",
      command: { command: "snapshot", args: { browserId: BROWSER_A } } as BrowserAutomationCommand,
    },
    {
      label: "evaluate",
      command: {
        command: "evaluate",
        args: { browserId: BROWSER_A, function: "() => document.title" },
      } as BrowserAutomationCommand,
    },
    {
      label: "click",
      command: {
        command: "click",
        args: { browserId: BROWSER_A, ref: "@e1" },
      } as BrowserAutomationCommand,
    },
    {
      label: "upload",
      command: {
        command: "upload",
        args: { browserId: BROWSER_A, ref: "@e1", filePaths: ["a.txt"] },
      } as BrowserAutomationCommand,
    },
  ])("$label fails closed with browser_denied when workspaceId is omitted", async ({ command }) => {
    const registry = new FakeRegistry();
    registry.register(BROWSER_A, WORKSPACE_A, new FakeTab(1, "https://a.test", "A"), SERVER_A);

    const result = await executeAutomationCommand(
      automationRequest(command, { requestId: "req-missing-ws", workspaceId: "" }),
      registry,
      DEFAULT_CONTEXT,
    );

    expect(result).toEqual({
      requestId: "req-missing-ws",
      ok: false,
      error: {
        code: "browser_denied",
        message: expect.stringMatching(/workspace/i),
        retryable: false,
      },
    });
  });

  test("isolates tabs across servers even when workspaceId matches", async () => {
    const registry = new FakeRegistry();
    registry.register(BROWSER_A, WORKSPACE_A, new FakeTab(1, "https://a.test", "A"), SERVER_A);
    registry.register(BROWSER_B, WORKSPACE_A, new FakeTab(2, "https://b.test", "B"), SERVER_B);

    const listed = await executeAutomationCommand(
      automationRequest({ command: "list_tabs", args: {} }, { requestId: "req-list-b" }),
      registry,
      { serverId: SERVER_B, uploadRoot: null },
    );
    expect(listed).toEqual({
      requestId: "req-list-b",
      ok: true,
      result: {
        command: "list_tabs",
        tabs: [
          {
            browserId: BROWSER_B,
            workspaceId: WORKSPACE_A,
            url: "https://b.test",
            title: "B",
            isActive: false,
            isLoading: false,
            canGoBack: true,
            canGoForward: false,
          },
        ],
      },
    });

    const crossHostSnapshot = await executeAutomationCommand(
      automationRequest(
        { command: "snapshot", args: { browserId: BROWSER_A } },
        { requestId: "req-cross-host" },
      ),
      registry,
      { serverId: SERVER_B, uploadRoot: null },
    );
    expect(crossHostSnapshot).toEqual({
      requestId: "req-cross-host",
      ok: false,
      error: {
        code: "browser_tab_not_found",
        message: `No browser tab found for ID: ${BROWSER_A}`,
        retryable: false,
      },
    });
  });

  test("list tabs filters destroyed tabs out of the visible tab list", () => {
    const liveTab = new FakeTab(1, "https://a.test", "A");
    const destroyedTab = new FakeTab(2, "https://dead.test", "Dead");
    destroyedTab.destroyed = true;
    const registry = new FakeRegistry();
    registry.register(BROWSER_A, WORKSPACE_A, liveTab);
    registry.register(BROWSER_B, WORKSPACE_A, destroyedTab);
    registry.setActiveBrowser(WORKSPACE_A, BROWSER_A);

    const result = executeAutomationCommand(
      automationRequest({ command: "list_tabs", args: {} }, { requestId: "req-live" }),
      registry,
      DEFAULT_CONTEXT,
    );

    expect(result).toEqual({
      requestId: "req-live",
      ok: true,
      result: {
        command: "list_tabs",
        tabs: [
          {
            browserId: BROWSER_A,
            workspaceId: WORKSPACE_A,
            url: "https://a.test",
            title: "A",
            isActive: true,
            isLoading: false,
            canGoBack: true,
            canGoForward: false,
          },
        ],
      },
    });
  });

  test("list tabs returns an empty list when the workspace has no registered tabs", () => {
    const result = executeAutomationCommand(
      automationRequest({ command: "list_tabs", args: {} }, { requestId: "req-empty" }),
      new FakeRegistry(),
      DEFAULT_CONTEXT,
    );

    expect(result).toEqual({
      requestId: "req-empty",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
  });

  test("tab commands return tab not found for an id in another workspace", async () => {
    const registry = new FakeRegistry();
    registry.register(BROWSER_A, WORKSPACE_B, new FakeTab(1, "https://a.test", "A"));

    const result = await executeAutomationCommand(
      automationRequest(
        { command: "snapshot", args: { browserId: BROWSER_A } },
        { requestId: "req-snapshot" },
      ),
      registry,
      DEFAULT_CONTEXT,
    );

    expect(result).toEqual({
      requestId: "req-snapshot",
      ok: false,
      error: {
        code: "browser_tab_not_found",
        message: `No browser tab found for ID: ${BROWSER_A}`,
        retryable: false,
      },
    });
  });

  test("tab commands return tab closed for a destroyed explicit tab", async () => {
    const tab = new FakeTab(1, "https://a.test", "A");
    tab.destroyed = true;
    const registry = new FakeRegistry();
    registry.register(BROWSER_A, WORKSPACE_A, tab);

    const result = await executeAutomationCommand(
      automationRequest(
        { command: "snapshot", args: { browserId: BROWSER_A } },
        { requestId: "req-snapshot" },
      ),
      registry,
      DEFAULT_CONTEXT,
    );

    expect(result).toEqual({
      requestId: "req-snapshot",
      ok: false,
      error: {
        code: "browser_tab_closed",
        message: `Browser tab ${BROWSER_A} has been closed`,
        retryable: false,
      },
    });
  });

  test("snapshot and click use refs from the same explicit tab", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = [
      {
        role: "button",
        tagName: "button",
        name: "Submit",
        ref: "@e1",
      },
    ];

    const snapshot = await browser.snapshot();
    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e1" },
    });

    expect(snapshot).toEqual({
      requestId: "req-snapshot",
      ok: true,
      result: {
        command: "snapshot",
        browserId: BROWSER_A,
        workspaceId: WORKSPACE_A,
        url: "https://a.test/form",
        title: "Fixture",
        format: "aria-yaml",
        snapshot: '- document "Fixture"\n  - button "Submit" [ref=@e1]',
        truncated: false,
        stats: { nodeCount: 2, refCount: 1, textLength: 50, iframeCount: 0, maxDepth: 1 },
      },
    });
    expect(click).toEqual({
      requestId: "req-click",
      ok: true,
      result: { command: "click", browserId: BROWSER_A, ref: "@e1", x: 40, y: 30 },
    });
    expect(browser.tab.debugCommands).toEqual([
      {
        command: "Emulation.setFocusEmulationEnabled",
        params: { enabled: true },
      },
      {
        command: "Input.dispatchMouseEvent",
        params: { type: "mouseMoved", x: 40, y: 30, button: "none", modifiers: 0 },
      },
      {
        command: "Input.dispatchMouseEvent",
        params: {
          type: "mousePressed",
          x: 40,
          y: 30,
          button: "left",
          buttons: 1,
          clickCount: 1,
          modifiers: 0,
        },
      },
      {
        command: "Input.dispatchMouseEvent",
        params: {
          type: "mouseReleased",
          x: 40,
          y: 30,
          button: "left",
          buttons: 0,
          clickCount: 1,
          modifiers: 0,
        },
      },
    ]);
  });

  test("click options choose the trusted mouse button, double-click count, and modifiers", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = [
      {
        role: "button",
        tagName: "button",
        name: "Open menu",
        ref: "@e1",
      },
    ];

    await browser.snapshot();
    const click = await browser.execute({
      command: "click",
      args: {
        browserId: BROWSER_A,
        ref: "@e1",
        button: "right",
        doubleClick: true,
        modifiers: ["Control", "Shift"],
      },
    });

    expect(click).toEqual({
      requestId: "req-click",
      ok: true,
      result: { command: "click", browserId: BROWSER_A, ref: "@e1", x: 40, y: 30 },
    });
    expect(browser.tab.debugCommands.map((entry) => entry.params)).toEqual([
      { enabled: true },
      { type: "mouseMoved", x: 40, y: 30, button: "none", modifiers: 10 },
      {
        type: "mousePressed",
        x: 40,
        y: 30,
        button: "right",
        buttons: 2,
        clickCount: 1,
        modifiers: 10,
      },
      {
        type: "mouseReleased",
        x: 40,
        y: 30,
        button: "right",
        buttons: 0,
        clickCount: 1,
        modifiers: 10,
      },
      {
        type: "mousePressed",
        x: 40,
        y: 30,
        button: "right",
        buttons: 2,
        clickCount: 2,
        modifiers: 10,
      },
      {
        type: "mouseReleased",
        x: 40,
        y: 30,
        button: "right",
        buttons: 0,
        clickCount: 2,
        modifiers: 10,
      },
    ]);
  });

  test("commands include dialogs handled during the command", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();

    requireSnapshotRefs(await browser.snapshot());
    browser.tab.dialogsToCapture = [
      {
        type: "alert",
        message: "Saved",
        action: "accepted",
        timestamp: 123,
      },
    ];
    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e1" },
    });

    expect(click).toEqual({
      requestId: "req-click",
      ok: true,
      result: { command: "click", browserId: BROWSER_A, ref: "@e1", x: 40, y: 30 },
      dialogs: [
        {
          type: "alert",
          message: "Saved",
          action: "accepted",
          timestamp: 123,
        },
      ],
    });
  });

  test.each([
    {
      name: "fill updates a ref from the latest snapshot",
      command: { command: "fill", args: { browserId: BROWSER_A, ref: "@e1", value: "Ada" } },
      result: { command: "fill", browserId: BROWSER_A, ref: "@e1" },
      scriptParts: ['"@e1"', "Ada"],
    },
    {
      name: "select sets the requested value on a ref",
      command: { command: "select", args: { browserId: BROWSER_A, ref: "@e3", value: "us" } },
      result: { command: "select", browserId: BROWSER_A, ref: "@e3", value: "us" },
      scriptParts: ['"@e3"', "us"],
    },
  ] as const)("$name", async ({ command, result, scriptParts }) => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();

    requireSnapshotRefs(await browser.snapshot());
    const action = await browser.execute(command);

    expect(action).toEqual({
      requestId: `req-${command.command}`,
      ok: true,
      result,
    });
    expect(containsScript(browser.tab, ...scriptParts)).toBe(true);
  });

  test("hover moves the trusted browser pointer to the actionable point", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();

    requireSnapshotRefs(await browser.snapshot());
    const action = await browser.execute({
      command: "hover",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });

    expect(action).toEqual({
      requestId: "req-hover",
      ok: true,
      result: { command: "hover", browserId: BROWSER_A, ref: "@e4", x: 40, y: 30 },
    });
    expect(browser.tab.debugCommands).toEqual([
      {
        command: "Input.dispatchMouseEvent",
        params: { type: "mouseMoved", x: 40, y: 30, button: "none" },
      },
    ]);
  });

  test("scroll sends trusted wheel input at the viewport center", async () => {
    const browser = new BrowserAutomationHarness();

    const action = await browser.execute({
      command: "scroll",
      args: { browserId: BROWSER_A, deltaX: 10, deltaY: 400 },
    });

    expect(action).toEqual({
      requestId: "req-scroll",
      ok: true,
      result: {
        command: "scroll",
        browserId: BROWSER_A,
        deltaX: 10,
        deltaY: 400,
        x: 640,
        y: 400,
      },
    });
    expect(browser.tab.debugCommands).toEqual([
      {
        command: "Input.dispatchMouseEvent",
        params: { type: "mouseWheel", x: 640, y: 400, deltaX: 10, deltaY: 400 },
      },
    ]);
  });

  test("scroll with a ref sends trusted wheel input at the actionable point", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();

    requireSnapshotRefs(await browser.snapshot());
    const action = await browser.execute({
      command: "scroll",
      args: { browserId: BROWSER_A, ref: "@e4", deltaX: 0, deltaY: -120 },
    });

    expect(action).toEqual({
      requestId: "req-scroll",
      ok: true,
      result: {
        command: "scroll",
        browserId: BROWSER_A,
        ref: "@e4",
        deltaX: 0,
        deltaY: -120,
        x: 40,
        y: 30,
      },
    });
    expect(browser.tab.debugCommands.at(-1)).toEqual({
      command: "Input.dispatchMouseEvent",
      params: { type: "mouseWheel", x: 40, y: 30, deltaX: 0, deltaY: -120 },
    });
  });

  test("drag sends trusted pointer input between actionable points", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();
    browser.tab.actionabilityResult = {
      ok: true,
      target: { point: { x: 100, y: 50 }, rect: { x: 80, y: 30, width: 40, height: 40 } },
    };

    requireSnapshotRefs(await browser.snapshot());
    const action = await browser.execute({
      command: "drag",
      args: { browserId: BROWSER_A, sourceRef: "@e4", targetRef: "@e5" },
    });

    expect(action).toEqual({
      requestId: "req-drag",
      ok: true,
      result: {
        command: "drag",
        browserId: BROWSER_A,
        sourceRef: "@e4",
        targetRef: "@e5",
        sourceX: 100,
        sourceY: 50,
        targetX: 100,
        targetY: 50,
      },
    });
    expect(browser.tab.debugCommands.map((entry) => entry.command)).toEqual([
      "Emulation.setFocusEmulationEnabled",
      "Input.dispatchMouseEvent",
      "Input.dispatchMouseEvent",
      "Input.dispatchMouseEvent",
      "Input.dispatchMouseEvent",
      "Input.dispatchMouseEvent",
    ]);
    expect(browser.tab.debugCommands.at(2)?.params).toMatchObject({
      type: "mousePressed",
      x: 100,
      y: 50,
      button: "left",
      buttons: 1,
    });
    expect(browser.tab.debugCommands.at(-1)?.params).toMatchObject({
      type: "mouseReleased",
      x: 100,
      y: 50,
      button: "left",
      buttons: 0,
    });
  });

  test("fill with an empty string clears a ref through the regular fill path", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();

    requireSnapshotRefs(await browser.snapshot());
    const action = await browser.execute({
      command: "fill",
      args: { browserId: BROWSER_A, ref: "@e1", value: "" },
    });

    expect(action).toEqual({
      requestId: "req-fill",
      ok: true,
      result: { command: "fill", browserId: BROWSER_A, ref: "@e1" },
    });
    expect(containsScript(browser.tab, '"@e1"', 'const nextValue = "";')).toBe(true);
  });

  test("refs become stale after navigation changes the tab URL", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();

    requireSnapshotRefs(await browser.snapshot());
    await browser.execute({
      command: "navigate",
      args: { browserId: BROWSER_A, url: "https://a.test/next" },
    });
    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e1" },
    });

    expect(click).toEqual({
      requestId: "req-click",
      ok: false,
      error: {
        code: "browser_stale_ref",
        message: "Browser element reference @e1 is stale. Take a new snapshot and try again.",
        retryable: false,
      },
    });
  });

  test("refs become stale when the same URL no longer contains the element", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();

    requireSnapshotRefs(await browser.snapshot());
    browser.tab.actionScriptResult = false;
    const fill = await browser.execute({
      command: "fill",
      args: { browserId: BROWSER_A, ref: "@e1", value: "Ada" },
    });

    expect(fill).toEqual({
      requestId: "req-fill",
      ok: false,
      error: {
        code: "browser_stale_ref",
        message: "Browser element reference @e1 is stale. Take a new snapshot and try again.",
        retryable: false,
      },
    });
  });

  test("click returns a retryable browser timeout when the ref never becomes actionable", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();
    browser.tab.actionabilityResult = { ok: false, reason: "timeout", detail: "disabled" };

    requireSnapshotRefs(await browser.snapshot());
    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e2" },
    });

    expect(click).toEqual({
      requestId: "req-click",
      ok: false,
      error: {
        code: "browser_timeout",
        message: "Timed out waiting for browser element @e2 to become actionable.",
        retryable: true,
      },
    });
    expect(browser.tab.debugCommands).toEqual([]);
  });

  test("command failures include dialogs handled before the failure", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();
    browser.tab.actionabilityResult = { ok: false, reason: "timeout", detail: "disabled" };

    requireSnapshotRefs(await browser.snapshot());
    browser.tab.dialogsToCapture = [
      {
        type: "prompt",
        message: "Name?",
        defaultValue: "Maya",
        action: "dismissed",
        timestamp: 124,
      },
    ];
    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e2" },
    });

    expect(click).toEqual({
      requestId: "req-click",
      ok: false,
      error: {
        code: "browser_timeout",
        message: "Timed out waiting for browser element @e2 to become actionable.",
        retryable: true,
      },
      dialogs: [
        {
          type: "prompt",
          message: "Name?",
          defaultValue: "Maya",
          action: "dismissed",
          timestamp: 124,
        },
      ],
    });
  });

  test("wait resolves when the explicit tab contains the requested text", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.bodyText = "Ready";

    const result = await browser.execute({
      command: "wait",
      args: { browserId: BROWSER_A, text: "Ready", timeoutMs: 100 },
    });

    expect(result).toEqual({
      requestId: "req-wait",
      ok: true,
      result: { command: "wait", browserId: BROWSER_A, matched: "text" },
    });
  });

  test("wait returns a retryable timeout when text never appears", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.bodyText = "Still loading";

    const result = await browser.execute({
      command: "wait",
      args: { browserId: BROWSER_A, text: "Ready", timeoutMs: 1 },
    });

    expect(result).toEqual({
      requestId: "req-wait",
      ok: false,
      error: {
        code: "browser_timeout",
        message: "Timed out waiting for browser text: Ready",
        retryable: true,
      },
    });
  });

  test("type focuses a ref in DOM without CDP mousePressed before inserting text", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();

    requireSnapshotRefs(await browser.snapshot());
    const action = await browser.execute({
      command: "type",
      args: { browserId: BROWSER_A, ref: "@e1", text: "Ada" },
    });

    expect(action).toEqual({
      requestId: "req-type",
      ok: true,
      result: { command: "type", browserId: BROWSER_A, ref: "@e1", x: 40, y: 30 },
    });
    expect(containsScript(browser.tab, "element.focus({ preventScroll: true })")).toBe(true);
    expect(containsScript(browser.tab, "setSelectionRange")).toBe(true);
    expect(browser.tab.insertedText).toEqual(["Ada"]);
    expect(browser.tab.debugCommands).toEqual([]);
  });

  test("type inserts text through the tab, not the window-wide debugger input", async () => {
    const browser = new BrowserAutomationHarness();

    const action = await browser.execute({
      command: "type",
      args: { browserId: BROWSER_A, text: "Ada" },
    });

    expect(action).toEqual({
      requestId: "req-type",
      ok: true,
      result: { command: "type", browserId: BROWSER_A },
    });
    expect(browser.tab.insertedText).toEqual(["Ada"]);
    expect(browser.tab.debugCommands).toEqual([]);
  });

  test("keypress dispatches a trusted key to the focused element when ref is omitted", async () => {
    const browser = new BrowserAutomationHarness();

    const action = await browser.execute({
      command: "keypress",
      args: { browserId: BROWSER_A, key: "Enter" },
    });

    expect(action).toEqual({
      requestId: "req-keypress",
      ok: true,
      result: { command: "keypress", browserId: BROWSER_A, key: "Enter" },
    });
    expect(browser.tab.inputEvents).toEqual([
      {
        type: "keyDown",
        keyCode: "Enter",
        skipIfUnhandled: true,
      },
      {
        type: "keyUp",
        keyCode: "Enter",
        skipIfUnhandled: true,
      },
    ]);
    expect(browser.tab.debugCommands).toEqual([]);
  });

  test("keypress focuses a non-editable ref without clicking before the trusted key", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();
    browser.tab.rejectEditableActionability = true;

    requireSnapshotRefs(await browser.snapshot());
    const action = await browser.execute({
      command: "keypress",
      args: { browserId: BROWSER_A, ref: "@e4", key: "Enter" },
    });

    expect(action).toEqual({
      requestId: "req-keypress",
      ok: true,
      result: { command: "keypress", browserId: BROWSER_A, key: "Enter", ref: "@e4", x: 40, y: 30 },
    });
    expect(containsScript(browser.tab, "element.focus({ preventScroll: true })")).toBe(true);
    expect(browser.tab.inputEvents).toEqual([
      {
        type: "keyDown",
        keyCode: "Enter",
        skipIfUnhandled: true,
      },
      {
        type: "keyUp",
        keyCode: "Enter",
        skipIfUnhandled: true,
      },
    ]);
    expect(browser.tab.debugCommands).toEqual([]);
  });

  test("keypress focuses an editable ref in DOM without CDP mousePressed before the trusted key", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();

    requireSnapshotRefs(await browser.snapshot());
    Object.defineProperty(browser.tab, "sendDebugCommand", { value: undefined });

    const action = await browser.execute({
      command: "keypress",
      args: { browserId: BROWSER_A, ref: "@e1", key: "Enter" },
    });

    expect(action).toEqual({
      requestId: "req-keypress",
      ok: true,
      result: { command: "keypress", browserId: BROWSER_A, key: "Enter", ref: "@e1", x: 40, y: 30 },
    });
    expect(containsScript(browser.tab, "element.focus({ preventScroll: true })")).toBe(true);
    expect(browser.tab.inputEvents).toEqual([
      {
        type: "keyDown",
        keyCode: "Enter",
        skipIfUnhandled: true,
      },
      {
        type: "keyUp",
        keyCode: "Enter",
        skipIfUnhandled: true,
      },
    ]);
  });

  test("navigate loads the requested HTTP URL in the explicit tab", async () => {
    const browser = new BrowserAutomationHarness();

    const result = await browser.execute({
      command: "navigate",
      args: { browserId: BROWSER_A, url: "https://example.com/next" },
    });

    expect(result).toEqual({
      requestId: "req-navigate",
      ok: true,
      result: { command: "navigate", browserId: BROWSER_A, url: "https://example.com/next" },
    });
    expect(browser.tab.loadedUrls).toEqual(["https://example.com/next"]);
  });

  test("navigate denies non-http URLs before loading the explicit tab", async () => {
    const browser = new BrowserAutomationHarness();

    const result = await browser.execute({
      command: "navigate",
      args: { browserId: BROWSER_A, url: "file:///tmp/secret.txt" },
    });

    expect(result).toEqual({
      requestId: "req-navigate",
      ok: false,
      error: {
        code: "browser_denied",
        message: "Browser navigation only supports http and https URLs.",
        retryable: false,
      },
    });
    expect(browser.tab.loadedUrls).toEqual([]);
  });

  test("navigation actions dispatch to the explicit tab", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.canNavigateForward = true;

    const back = await executeAutomationCommand(
      automationRequest(
        { command: "back", args: { browserId: BROWSER_A } },
        { requestId: "req-back" },
      ),
      browser.registry,
      DEFAULT_CONTEXT,
    );
    const forward = await executeAutomationCommand(
      automationRequest(
        { command: "forward", args: { browserId: BROWSER_A } },
        { requestId: "req-forward" },
      ),
      browser.registry,
      DEFAULT_CONTEXT,
    );
    const reload = await executeAutomationCommand(
      automationRequest(
        { command: "reload", args: { browserId: BROWSER_A } },
        { requestId: "req-reload" },
      ),
      browser.registry,
      DEFAULT_CONTEXT,
    );

    expect(back).toEqual({
      requestId: "req-back",
      ok: true,
      result: { command: "back", browserId: BROWSER_A },
    });
    expect(forward).toEqual({
      requestId: "req-forward",
      ok: true,
      result: { command: "forward", browserId: BROWSER_A },
    });
    expect(reload).toEqual({
      requestId: "req-reload",
      ok: true,
      result: { command: "reload", browserId: BROWSER_A },
    });
    expect(browser.tab.actions).toEqual(["back", "forward", "reload"]);
  });

  test("back and forward fail when the tab has no matching history entry", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.canNavigateBack = false;
    browser.tab.canNavigateForward = false;

    const back = await browser.execute({
      command: "back",
      args: { browserId: BROWSER_A },
    });
    const forward = await browser.execute({
      command: "forward",
      args: { browserId: BROWSER_A },
    });

    expect(back).toEqual({
      requestId: "req-back",
      ok: false,
      error: {
        code: "browser_denied",
        message: "There is nothing to go back to.",
        retryable: false,
      },
    });
    expect(forward).toEqual({
      requestId: "req-forward",
      ok: false,
      error: {
        code: "browser_denied",
        message: "There is nothing to go forward to.",
        retryable: false,
      },
    });
    expect(browser.tab.actions).toEqual([]);
  });

  test.each([
    {
      command: { command: "resize", args: { browserId: BROWSER_A, width: 1024, height: 768 } },
      message: "browser_resize is handled by the app runtime.",
    },
    {
      command: { command: "close_tab", args: { browserId: BROWSER_A } },
      message: "browser_close_tab is handled by the app runtime.",
    },
  ] satisfies Array<{ command: BrowserAutomationCommand; message: string }>)(
    "$command.command is app-runtime owned",
    async ({ command, message }) => {
      const browser = new BrowserAutomationHarness();

      await expect(browser.execute(command)).resolves.toEqual({
        requestId: `req-${command.command}`,
        ok: false,
        error: {
          code: "browser_unsupported",
          message,
          retryable: false,
        },
      });
    },
  );

  test("logs returns bounded console messages and network entries from the explicit tab", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.consoleMessages = [
      { level: "debug", message: "boot", timestamp: 1 },
      { level: "info", message: "ready", source: "console", line: 3, timestamp: 2 },
    ];
    browser.tab.networkEntries = [
      { url: "https://a.test/ignored", startTime: 1, duration: 2 },
      {
        url: "https://a.test/app.js",
        method: "GET",
        status: 200,
        type: "script",
        startTime: 3,
        duration: 4,
        transferSize: 123,
      },
    ];

    const result = await browser.execute({
      command: "logs",
      args: { browserId: BROWSER_A, maxEntries: 1 },
    });

    expect(result).toEqual({
      requestId: "req-logs",
      ok: true,
      result: {
        command: "logs",
        browserId: BROWSER_A,
        console: [{ level: "info", message: "ready", source: "console", line: 3, timestamp: 2 }],
        network: [
          {
            url: "https://a.test/app.js",
            method: "GET",
            status: 200,
            type: "script",
            startTime: 3,
            duration: 4,
            transferSize: 123,
          },
        ],
      },
    });
  });

  test("logs reports the HTTP status the browser recorded, and none it did not", async () => {
    const timing = (name: string, initiatorType: string, responseStatus?: number) => ({
      name,
      initiatorType,
      startTime: 1,
      duration: 2,
      transferSize: 3,
      ...(responseStatus === undefined ? {} : { responseStatus }),
    });
    const browser = browserWithTimingEntries({
      resource: [
        timing("https://a.test/api/orders", "fetch", 404),
        // Chromium reports 0 for a cross-origin response that sends no Timing-Allow-Origin.
        timing("https://cdn.test/lib.js", "script", 0),
        // A browser without the field.
        timing("https://a.test/old.css", "css"),
      ],
      navigation: [timing("https://a.test/form", "navigation", 200)],
    });

    const result = await browser.execute({ command: "logs", args: { browserId: BROWSER_A } });

    expect(result).toEqual({
      requestId: "req-logs",
      ok: true,
      result: {
        command: "logs",
        browserId: BROWSER_A,
        console: [],
        network: [
          {
            url: "https://a.test/api/orders",
            type: "fetch",
            status: 404,
            startTime: 1,
            duration: 2,
            transferSize: 3,
          },
          {
            url: "https://cdn.test/lib.js",
            type: "script",
            startTime: 1,
            duration: 2,
            transferSize: 3,
          },
          {
            url: "https://a.test/old.css",
            type: "css",
            startTime: 1,
            duration: 2,
            transferSize: 3,
          },
          {
            url: "https://a.test/form",
            method: "GET",
            type: "navigation",
            status: 200,
            startTime: 1,
            duration: 2,
            transferSize: 3,
          },
        ],
      },
    });
  });

  test("evaluate returns primitive JSON from the page context", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.evaluateScriptResult = { ok: true, resultJson: "42" };

    const result = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, function: "() => 42" },
    });

    expect(result).toEqual({
      requestId: "req-evaluate",
      ok: true,
      result: {
        command: "evaluate",
        browserId: BROWSER_A,
        resultJson: "42",
        truncated: false,
      },
    });
    expect(containsScript(browser.tab, "__PASEO_BROWSER_EVALUATE__", "() => 42")).toBe(true);
  });

  test("evaluate returns object JSON from the page context", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.evaluateScriptResult = {
      ok: true,
      resultJson: '{"title":"Fixture","ready":true}',
    };

    const result = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, function: "() => ({ title: document.title, ready: true })" },
    });

    expect(result).toEqual({
      requestId: "req-evaluate",
      ok: true,
      result: {
        command: "evaluate",
        browserId: BROWSER_A,
        resultJson: '{"title":"Fixture","ready":true}',
        truncated: false,
      },
    });
  });

  test("evaluate passes the resolved ref element as the first argument", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();
    browser.tab.evaluateScriptResult = { ok: true, resultJson: '"Name"' };

    requireSnapshotRefs(await browser.snapshot());
    const result = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, ref: "@e1", function: "(element) => element.name" },
    });

    expect(result).toEqual({
      requestId: "req-evaluate",
      ok: true,
      result: {
        command: "evaluate",
        browserId: BROWSER_A,
        resultJson: '"Name"',
        truncated: false,
      },
    });
    expect(containsScript(browser.tab, '"@e1"', "__PASEO_BROWSER_AUTOMATION__?.resolve")).toBe(
      true,
    );
  });

  test("evaluate returns stale ref when the target ref cannot be resolved", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();

    requireSnapshotRefs(await browser.snapshot());
    const result = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, ref: "@e9", function: "(element) => element.name" },
    });

    expect(result).toEqual({
      requestId: "req-evaluate",
      ok: false,
      error: {
        code: "browser_stale_ref",
        message: "Browser element reference @e9 is stale. Take a new snapshot and try again.",
        retryable: false,
      },
    });
  });

  test("evaluate converts thrown page code into a bounded unknown error", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.evaluateScriptResult = { error: `${"x".repeat(2_100)}boom` };

    const result = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, function: "() => { throw new Error('boom'); }" },
    });

    expect(result).toEqual({
      requestId: "req-evaluate",
      ok: false,
      error: {
        code: "browser_unknown_error",
        message: "x".repeat(2_000),
        retryable: false,
      },
    });
  });

  test("evaluate returns oversized results with explicit truncation", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.evaluateScriptResult = { ok: true, resultJson: "x".repeat(80_010) };

    const result = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, function: "() => 'large'" },
    });

    expect(result).toEqual({
      requestId: "req-evaluate",
      ok: true,
      result: {
        command: "evaluate",
        browserId: BROWSER_A,
        resultJson: JSON.stringify("x".repeat(79_000)),
        truncated: true,
      },
    });
    if (!result.ok) {
      throw new Error("Expected evaluate to succeed");
    }
    expect(JSON.parse(result.result.resultJson)).toBe("x".repeat(79_000));
  });

  test("evaluate caps oversized results inside the page script", async () => {
    const browser = new BrowserAutomationHarness();

    await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, function: "() => 'large'" },
    });

    expect(
      containsScript(browser.tab, "__PASEO_BROWSER_EVALUATE__", "resultJson.length <= 80000"),
    ).toBe(true);
    expect(containsScript(browser.tab, "resultJson.slice(0, 79000)")).toBe(true);
  });

  describe.each([
    { page: "allows eval", allowEval: true },
    { page: "forbids eval (its Content Security Policy omits 'unsafe-eval')", allowEval: false },
  ])("evaluate on a page that $page", ({ allowEval }) => {
    const evaluate = (browser: BrowserAutomationHarness, source: string) =>
      browser.execute({
        command: "evaluate",
        args: { browserId: BROWSER_A, function: source },
      });

    test("runs the function and returns its result as JSON", async () => {
      const browser = browserEvaluatingIn(pageRunningInjectedScripts({ allowEval }));

      expect(await evaluate(browser, "() => document.title")).toEqual({
        requestId: "req-evaluate",
        ok: true,
        result: {
          command: "evaluate",
          browserId: BROWSER_A,
          resultJson: '"Fixture"',
          truncated: false,
        },
      });
    });

    test("awaits an async function", async () => {
      const browser = browserEvaluatingIn(pageRunningInjectedScripts({ allowEval }));

      const result = await evaluate(
        browser,
        "async () => { await Promise.resolve(); return 6 * 7; }",
      );

      expect(result).toMatchObject({ ok: true, result: { resultJson: "42" } });
    });

    test("resolves names against the page's globals, never the wrapper's own", async () => {
      const globals = {
        element: "page element",
        args: "page args",
        value: "page value",
        resultJson: "page json",
        userFunction: "page function",
        __paseoEvaluate: "page wrapper",
        readFunction: "page reader",
      };
      const browser = browserEvaluatingIn(pageRunningInjectedScripts({ allowEval, globals }));

      const result = await evaluate(
        browser,
        "() => [element, args, value, resultJson, userFunction, __paseoEvaluate, readFunction]",
      );

      expect(result).toMatchObject({
        ok: true,
        result: { resultJson: JSON.stringify(Object.values(globals)) },
      });
    });

    test("reports what the function throws", async () => {
      const browser = browserEvaluatingIn(pageRunningInjectedScripts({ allowEval }));

      expect(await evaluate(browser, "() => { throw new Error('boom'); }")).toMatchObject({
        ok: false,
        error: { code: "browser_unknown_error", message: "boom" },
      });
    });

    test("reports an expression that is not a function", async () => {
      const browser = browserEvaluatingIn(pageRunningInjectedScripts({ allowEval }));

      expect(await evaluate(browser, "document.title")).toMatchObject({
        ok: false,
        error: {
          code: "browser_unknown_error",
          message: "browser_evaluate input must evaluate to a function.",
        },
      });
    });

    test("reports a syntax error with the compiler's own message, without touching the page", async () => {
      const browser = browserEvaluatingIn(pageRunningInjectedScripts({ allowEval }));

      const result = await evaluate(browser, "() => {");

      expect(result).toMatchObject({
        ok: false,
        error: { code: "browser_unknown_error", message: expect.stringMatching(/^Unexpected /) },
      });
      expect(containsScript(browser.tab, "__PASEO_BROWSER_EVALUATE__")).toBe(false);
    });
  });

  test("screenshot captures the painted viewport", async () => {
    const browser = new BrowserAutomationHarness();

    const result = await browser.execute({
      command: "screenshot",
      args: { browserId: BROWSER_A },
    });

    expect(result).toEqual({
      requestId: "req-screenshot",
      ok: true,
      result: {
        command: "screenshot",
        browserId: BROWSER_A,
        mimeType: "image/png",
        dataBase64: "iVBORwECAw==",
        width: 640,
        height: 480,
      },
    });
    expect(browser.tab.capturedViewports).toHaveLength(1);
    expect(browser.tab.capturedViewports[0].aborted).toBe(true);
    expect(browser.tab.actions).toEqual(["invalidate", "capture"]);
  });

  test("screenshot returns no-frame when the viewport never paints", async () => {
    vi.useFakeTimers();
    try {
      const browser = new BrowserAutomationHarness();
      browser.tab.captureNeverPaints = true;

      const resultPromise = browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A },
      });
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(resultPromise).resolves.toEqual({
        requestId: "req-screenshot",
        ok: false,
        error: {
          code: "screenshot_no_frame",
          message: "The tab has not painted yet. Retry the screenshot.",
          retryable: true,
        },
      });
      expect(browser.tab.actions).toEqual(["invalidate", "capture"]);
      expect(browser.tab.capturedViewports[0].aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("paint and pixel capture share the five-second screenshot budget", async () => {
    vi.useFakeTimers();
    try {
      const browser = new BrowserAutomationHarness();
      browser.tab.paintDelayMs = 4_000;
      browser.tab.captureNeverPaints = true;
      let result: unknown;
      void browser
        .execute({
          command: "screenshot",
          args: { browserId: BROWSER_A },
        })
        .then((value) => {
          result = value;
          return value;
        });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toMatchObject({ ok: false, error: { code: "screenshot_no_frame" } });
    } finally {
      vi.useRealTimers();
    }
  });

  test("screenshot surfaces ordinary viewport capture errors", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.captureThrows = true;

    await expect(
      browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A },
      }),
    ).rejects.toThrow("capture failed");

    expect(browser.tab.actions).toEqual(["invalidate", "capture"]);
  });

  test("overlapping screenshots serialize through the shared capture queue", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.deferCaptures = true;

    const first = browser.execute({
      command: "screenshot",
      args: { browserId: BROWSER_A },
    });
    await browser.tab.waitForCaptureStart(1);

    const second = browser.execute(
      {
        command: "screenshot",
        args: { browserId: BROWSER_A },
      },
      { requestId: "req-screenshot-2" },
    );
    await Promise.resolve();

    expect(browser.tab.actions).toEqual(["invalidate", "capture"]);

    browser.tab.finishNextCapture();
    await browser.tab.waitForCaptureStart(2);

    expect(browser.tab.actions).toEqual(["invalidate", "capture", "invalidate", "capture"]);

    browser.tab.finishNextCapture();
    await expect(first).resolves.toMatchObject({ requestId: "req-screenshot", ok: true });
    await expect(second).resolves.toMatchObject({ requestId: "req-screenshot-2", ok: true });
    expect(browser.tab.actions).toEqual(["invalidate", "capture", "invalidate", "capture"]);
  });

  test("overlapping screenshots across browser tabs serialize through the shared capture queue", async () => {
    const registry = new FakeRegistry();
    const firstTab = new FakeTab(1, "https://a.test", "A");
    const secondTab = new FakeTab(2, "https://b.test", "B");
    firstTab.deferCaptures = true;
    secondTab.deferCaptures = true;
    registry.register(BROWSER_A, WORKSPACE_A, firstTab);
    registry.register(BROWSER_B, WORKSPACE_A, secondTab);

    const first = executeAutomationCommand(
      automationRequest({
        command: "screenshot",
        args: { browserId: BROWSER_A },
      }),
      registry,
      DEFAULT_CONTEXT,
    );
    await firstTab.waitForCaptureStart(1);

    const second = executeAutomationCommand(
      automationRequest(
        {
          command: "screenshot",
          args: { browserId: BROWSER_B },
        },
        { requestId: "req-screenshot-2" },
      ),
      registry,
      DEFAULT_CONTEXT,
    );
    await Promise.resolve();

    expect(firstTab.actions).toEqual(["invalidate", "capture"]);
    expect(secondTab.actions).toEqual([]);

    firstTab.finishNextCapture();
    await secondTab.waitForCaptureStart(1);

    expect(firstTab.actions).toEqual(["invalidate", "capture"]);
    expect(secondTab.actions).toEqual(["invalidate", "capture"]);

    secondTab.finishNextCapture();
    await expect(first).resolves.toMatchObject({ requestId: "req-screenshot", ok: true });
    await expect(second).resolves.toMatchObject({ requestId: "req-screenshot-2", ok: true });
    expect(secondTab.actions).toEqual(["invalidate", "capture"]);
  });

  test("screenshot with fullPage captures off-viewport rows instead of repeating the viewport", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.pageContentHeight = 160;
    browser.tab.pageViewport = { width: 100, height: 80 };
    browser.tab.pageScrollY = 12;

    const result = await browser.execute({
      command: "screenshot",
      args: { browserId: BROWSER_A, fullPage: true },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result).toMatchObject({
      command: "screenshot",
      browserId: BROWSER_A,
      mimeType: "image/png",
      width: 100,
      height: 160,
    });
    const bytes = Buffer.from(result.result.dataBase64, "base64");
    const text = bytes.toString();
    const bitmap = text.startsWith("repeat:")
      ? (pageImageFromToken(text)?.toBitmap() ?? new Uint8Array())
      : bytes;
    expect(bitmap.length).toBe(100 * 160 * 4);
    expect(contentRowAt(bitmap, 100, 10)).toBe(10);
    expect(contentRowAt(bitmap, 100, 110)).toBe(110);
    expect(
      browser.tab.debugCommands
        .filter((entry) => entry.command === "Page.captureScreenshot")
        .map((entry) => entry.params?.captureBeyondViewport),
    ).toEqual([false, false]);
    expect(browser.tab.pageScrollY).toBe(12);
  });

  test("screenshot with fullPage returns unsupported when the page refuses to scroll", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.pageContentHeight = 160;
    browser.tab.pageViewport = { width: 100, height: 80 };
    browser.tab.pageScrollRefused = true;

    const result = await browser.execute({
      command: "screenshot",
      args: { browserId: BROWSER_A, fullPage: true },
    });

    expect(result).toEqual({
      requestId: "req-screenshot",
      ok: false,
      error: {
        code: "browser_unsupported",
        message: "The page did not stay at the requested full-page scroll position.",
        retryable: false,
      },
    });
  });

  test("screenshot with fullPage retries UnknownVizError until the first CDP frame appears", async () => {
    vi.useFakeTimers();
    try {
      const browser = new BrowserAutomationHarness();
      browser.tab.pageContentHeight = 160;
      browser.tab.pageViewport = { width: 100, height: 80 };
      browser.tab.fullPageCaptureFailuresBeforeSuccess = 1;

      const resultPromise = browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
      });
      await vi.advanceTimersByTimeAsync(200);

      await expect(resultPromise).resolves.toMatchObject({
        requestId: "req-screenshot",
        ok: true,
        result: { command: "screenshot", width: 100, height: 160 },
      });
      expect(
        browser.tab.debugCommands.filter((entry) => entry.command === "Page.captureScreenshot"),
      ).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test("screenshot with fullPage accepts a transparent tile when other tiles are painted", async () => {
    vi.useFakeTimers();
    try {
      const browser = new BrowserAutomationHarness();
      browser.tab.pageContentHeight = 160;
      browser.tab.pageViewport = { width: 100, height: 80 };
      browser.tab.fullPageUnpaintedCapturesBeforePainted = 1;

      const resultPromise = browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
      });
      await vi.advanceTimersByTimeAsync(200);

      await expect(resultPromise).resolves.toMatchObject({
        ok: true,
        result: { command: "screenshot", width: 100, height: 160 },
      });
      expect(
        browser.tab.debugCommands.filter((entry) => entry.command === "Page.captureScreenshot"),
      ).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("screenshot with fullPage returns retryable browser_timeout when the page never paints", async () => {
    vi.useFakeTimers();
    try {
      const browser = new BrowserAutomationHarness();
      browser.tab.pageContentHeight = 160;
      browser.tab.pageViewport = { width: 100, height: 80 };
      browser.tab.fullPageUnpaintedCapturesBeforePainted = Number.POSITIVE_INFINITY;

      const resultPromise = browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
      });
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(resultPromise).resolves.toEqual({
        requestId: "req-screenshot",
        ok: false,
        error: {
          code: "browser_timeout",
          message: "Full-page screenshot exceeded the 30-second capture budget.",
          retryable: true,
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("screenshot with fullPage returns retryable browser_timeout when the first paint never resolves", async () => {
    vi.useFakeTimers();
    try {
      const browser = new BrowserAutomationHarness();
      browser.tab.pageContentHeight = 160;
      browser.tab.pageViewport = { width: 100, height: 80 };
      browser.tab.paintNeverResolves = true;

      const resultPromise = browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
      });
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(resultPromise).resolves.toEqual({
        requestId: "req-screenshot",
        ok: false,
        error: {
          code: "browser_timeout",
          message: "Full-page screenshot exceeded the 30-second capture budget.",
          retryable: true,
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("screenshot with fullPage restores the guest before releasing the queue when a tile paint hangs", async () => {
    vi.useFakeTimers();
    try {
      const browser = new BrowserAutomationHarness();
      browser.tab.pageContentHeight = 160;
      browser.tab.pageViewport = { width: 100, height: 80 };
      browser.tab.pageScrollY = 12;
      // Paint waits: the initial waitForPaint, captureFullPage's own wait, tile 1, then tile 2.
      browser.tab.fullPagePaintHangsAt = 4;

      const first = browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
      });
      await vi.advanceTimersByTimeAsync(30_000);

      await expect(first).resolves.toEqual({
        requestId: "req-screenshot",
        ok: false,
        error: {
          code: "browser_timeout",
          message: "Full-page screenshot exceeded the 30-second capture budget.",
          retryable: true,
        },
      });
      const endIndex = browser.tab.scripts.findIndex((code) =>
        code.includes("state.style.remove()"),
      );
      expect(endIndex).toBeGreaterThan(-1);
      expect(browser.tab.pageScrollY).toBe(12);

      browser.tab.fullPagePaintHangsAt = 0;
      const second = browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
      });
      await vi.advanceTimersByTimeAsync(1);
      await expect(second).resolves.toMatchObject({ ok: true });
      const nextBeginIndex = browser.tab.scripts.findIndex(
        (code, index) => index > endIndex && code.includes("scroll-snap-type: none"),
      );
      expect(nextBeginIndex).toBeGreaterThan(endIndex);
    } finally {
      vi.useRealTimers();
    }
  });

  test("screenshot with fullPage surfaces ordinary CDP capture errors", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.pageContentHeight = 160;
    browser.tab.pageViewport = { width: 100, height: 80 };
    browser.tab.fullPageScreenshotThrows = true;
    browser.tab.fullPageScreenshotErrorMessage = "Debugger detached";

    await expect(
      browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
      }),
    ).rejects.toThrow("Debugger detached");
  });

  test("upload resolves regular workspace files inside uploadRoot, including subdirectory cwd", async () => {
    const tempRoot = mkdtempSync(joinPath(tmpdir(), "paseo-upload-test-"));
    try {
      const workspaceRoot = joinPath(tempRoot, "workspace");
      const subDir = joinPath(workspaceRoot, "packages", "web");
      mkdirSync(joinPath(subDir, "uploads"), { recursive: true });
      const filePath = joinPath(subDir, "uploads", "a.txt");
      writeFileSync(filePath, "hello");
      const canonicalFilePath = realpathSync(filePath);

      const browser = new BrowserAutomationHarness();
      browser.tab.snapshotNodes = [
        {
          role: "textbox",
          tagName: "input",
          name: "Upload",
          ref: "@e1",
        },
      ];

      await browser.snapshot();
      const result = await browser.execute(
        {
          command: "upload",
          args: { browserId: BROWSER_A, ref: "@e1", filePaths: ["uploads/a.txt"] },
        },
        { cwd: subDir, uploadRoot: workspaceRoot },
      );

      expect(result).toEqual({
        requestId: "req-upload",
        ok: true,
        result: {
          command: "upload",
          browserId: BROWSER_A,
          ref: "@e1",
          filePaths: [canonicalFilePath],
        },
      });
      expect(browser.tab.debugCommands).toEqual([
        {
          command: "Runtime.evaluate",
          params: {
            expression: expect.stringContaining('"@e1"'),
            objectGroup: "paseo-browser-automation",
            returnByValue: false,
          },
        },
        { command: "DOM.describeNode", params: { objectId: "object-1" } },
        {
          command: "DOM.setFileInputFiles",
          params: { backendNodeId: 2, files: [canonicalFilePath] },
        },
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("upload rejects symlinks escaping uploadRoot, outside cwd, directories, and missing files", async () => {
    const tempRoot = mkdtempSync(joinPath(tmpdir(), "paseo-upload-containment-"));
    try {
      const workspaceRoot = joinPath(tempRoot, "workspace");
      const outsideDir = joinPath(tempRoot, "outside");
      mkdirSync(joinPath(workspaceRoot, "subdir"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      const outsideFile = joinPath(outsideDir, "outside.txt");
      writeFileSync(outsideFile, "outside-content");
      const escapeLink = joinPath(workspaceRoot, "escape-link.txt");
      symlinkSync(outsideFile, escapeLink);

      const cases: Array<{ label: string; cwd?: string; filePaths: string[] }> = [
        {
          label: "symlink pointing outside uploadRoot",
          cwd: workspaceRoot,
          filePaths: ["escape-link.txt"],
        },
        {
          label: "relative traversal outside uploadRoot",
          cwd: workspaceRoot,
          filePaths: ["../outside/outside.txt"],
        },
        { label: "cwd outside uploadRoot", cwd: outsideDir, filePaths: ["outside.txt"] },
        { label: "directory path", cwd: workspaceRoot, filePaths: ["subdir"] },
        { label: "missing file", cwd: workspaceRoot, filePaths: ["does-not-exist.txt"] },
      ];

      for (const testCase of cases) {
        const browser = new BrowserAutomationHarness();
        browser.tab.snapshotNodes = [
          {
            role: "textbox",
            tagName: "input",
            name: "Upload",
            ref: "@e1",
          },
        ];

        await browser.snapshot();
        const result = await browser.execute(
          {
            command: "upload",
            args: { browserId: BROWSER_A, ref: "@e1", filePaths: testCase.filePaths },
          },
          { cwd: testCase.cwd, uploadRoot: workspaceRoot },
        );

        expect(result, testCase.label).toEqual({
          requestId: "req-upload",
          ok: false,
          error: {
            code: "browser_unsupported",
            message: "browser_upload only accepts files inside the agent workspace.",
            retryable: false,
          },
        });
        expect(
          browser.tab.debugCommands.some((entry) => entry.command === "DOM.setFileInputFiles"),
          testCase.label,
        ).toBe(false);
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("upload fails closed when uploadRoot is null without calling DOM.setFileInputFiles", async () => {
    const tempRoot = mkdtempSync(joinPath(tmpdir(), "paseo-upload-null-root-"));
    try {
      const localFile = joinPath(tempRoot, "local.txt");
      writeFileSync(localFile, "local");
      const browser = new BrowserAutomationHarness();
      browser.tab.snapshotNodes = [
        {
          role: "textbox",
          tagName: "input",
          name: "Upload",
          ref: "@e1",
        },
      ];

      await browser.snapshot();
      const result = await browser.execute(
        {
          command: "upload",
          args: { browserId: BROWSER_A, ref: "@e1", filePaths: [localFile] },
        },
        { cwd: tempRoot, uploadRoot: null },
      );

      expect(result).toEqual({
        requestId: "req-upload",
        ok: false,
        error: {
          code: "browser_unsupported",
          message: expect.stringMatching(/local/i),
          retryable: false,
        },
      });
      expect(
        browser.tab.debugCommands.some((entry) => entry.command === "DOM.setFileInputFiles"),
      ).toBe(false);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("click and drag bracket CDP pointer presses with focus guard and release on failure", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();
    browser.tab.focusGuardMode = "ready";
    browser.tab.failFocusEmulation = true;

    requireSnapshotRefs(await browser.snapshot());
    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });
    expect(click).toMatchObject({ ok: true, result: { command: "click", ref: "@e4" } });
    expect(browser.tab.focusGuardEvents).toEqual(["acquire", "release"]);

    browser.tab.focusGuardEvents = [];
    browser.tab.failMousePress = true;
    await expect(
      browser.execute({
        command: "drag",
        args: { browserId: BROWSER_A, sourceRef: "@e4", targetRef: "@e5" },
      }),
    ).rejects.toThrow("mousePressed failed");
    expect(browser.tab.focusGuardEvents).toEqual(["acquire", "release"]);
  });

  test("click refuses pointer input with retryable browser_denied while the user is IME-composing", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();
    browser.tab.focusGuardMode = "composing";

    requireSnapshotRefs(await browser.snapshot());
    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });

    expect(click).toEqual({
      requestId: "req-click",
      ok: false,
      error: {
        code: "browser_denied",
        message: expect.stringContaining("input method"),
        retryable: true,
      },
    });
    expect(browser.tab.debugCommands).toEqual([]);
  });

  test("drag fails closed with retryable browser_timeout when the focus guard is unavailable", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();
    browser.tab.focusGuardMode = "unavailable";

    requireSnapshotRefs(await browser.snapshot());
    const drag = await browser.execute({
      command: "drag",
      args: { browserId: BROWSER_A, sourceRef: "@e4", targetRef: "@e5" },
    });

    expect(drag).toEqual({
      requestId: "req-drag",
      ok: false,
      error: {
        code: "browser_timeout",
        message: expect.stringContaining("keyboard focus"),
        retryable: true,
      },
    });
    expect(browser.tab.debugCommands).toEqual([]);
  });

  test("type DOM focus script positions caret at the end of inputs, textareas, and contenteditable", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();
    requireSnapshotRefs(await browser.snapshot());

    await browser.execute({
      command: "type",
      args: { browserId: BROWSER_A, ref: "@e1", text: "!" },
    });
    const focusScript = browser.tab.scripts.find((script) =>
      script.includes("element.focus({ preventScroll: true })"),
    );
    expect(focusScript).toBeDefined();

    // Verify <input> caret placement at end.
    const inputCalls: unknown[] = [];
    const inputDoc: { activeElement: unknown } = { activeElement: null };
    const inputElement = {
      isConnected: true,
      tagName: "INPUT",
      value: "hello",
      ownerDocument: inputDoc,
      getAttribute: (name: string) => (name === "type" ? "text" : null),
      focus: (opts: unknown) => {
        inputCalls.push(["focus", opts]);
        inputDoc.activeElement = inputElement;
      },
      setSelectionRange: (start: number, end: number) => inputCalls.push(["range", start, end]),
    };
    const inputResult = runInContext(
      focusScript!,
      createContext({
        window: {
          __PASEO_BROWSER_AUTOMATION__: {
            resolve: () => ({ ok: true, element: inputElement }),
          },
        },
      }),
    );
    expect(inputResult).toEqual({ focused: true });
    expect(inputCalls).toEqual([
      ["focus", { preventScroll: true }],
      ["range", 5, 5],
    ]);

    // Verify contenteditable caret collapse to end.
    const rangeCalls: unknown[] = [];
    const range = {
      selectNodeContents: (el: unknown) => rangeCalls.push(["selectNodeContents", el]),
      collapse: (toStart: boolean) => rangeCalls.push(["collapse", toStart]),
    };
    const selection = {
      removeAllRanges: () => rangeCalls.push(["removeAllRanges"]),
      addRange: (r: unknown) => rangeCalls.push(["addRange", r]),
    };
    const editableDoc: {
      activeElement: unknown;
      createRange: () => typeof range;
      defaultView: { getSelection: () => typeof selection };
    } = {
      activeElement: null,
      createRange: () => range,
      defaultView: { getSelection: () => selection },
    };
    const editableDiv = {
      isConnected: true,
      tagName: "DIV",
      isContentEditable: true,
      focus: (opts: unknown) => {
        rangeCalls.push(["focus", opts]);
        editableDoc.activeElement = editableDiv;
      },
      ownerDocument: editableDoc,
    };
    const editableResult = runInContext(
      focusScript!,
      createContext({
        window: {
          __PASEO_BROWSER_AUTOMATION__: {
            resolve: () => ({ ok: true, element: editableDiv }),
          },
        },
      }),
    );
    expect(editableResult).toEqual({ focused: true });
    expect(rangeCalls).toEqual([
      ["focus", { preventScroll: true }],
      ["selectNodeContents", editableDiv],
      ["collapse", false],
      ["removeAllRanges"],
      ["addRange", range],
    ]);

    // Verify non-focusable element reports focused: false rather than silently succeeding.
    const unfocusableDoc = { activeElement: null };
    const unfocusable = {
      isConnected: true,
      tagName: "DIV",
      focus: () => {},
      ownerDocument: unfocusableDoc,
    };
    const unfocusableResult = runInContext(
      focusScript!,
      createContext({
        window: {
          __PASEO_BROWSER_AUTOMATION__: {
            resolve: () => ({ ok: true, element: unfocusable }),
          },
        },
      }),
    );
    expect(unfocusableResult).toEqual({ focused: false });
  });

  test("type fails clearly without inserting text when the ref element refuses DOM focus", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = formElements();
    browser.tab.focusAcceptsTarget = false;
    requireSnapshotRefs(await browser.snapshot());

    const result = await browser.execute({
      command: "type",
      args: { browserId: BROWSER_A, ref: "@e1", text: "Ada" },
    });

    expect(result).toEqual({
      requestId: "req-type",
      ok: false,
      error: {
        code: "browser_timeout",
        message:
          "Browser element @e1 did not accept focus for typing. Click it first and try again.",
        retryable: true,
      },
    });
    expect(browser.tab.insertedText).toEqual([]);
  });
});
