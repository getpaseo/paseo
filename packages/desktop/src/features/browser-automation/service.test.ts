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
import type { CdpCommandSender } from "./cdp-session-queue.js";
import {
  FrameGoneError,
  type ChildFrame,
  type FrameDebugSession,
  type FrameExecutionContext,
} from "./frames.js";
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
  public constructor(
    private readonly bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
    private readonly size = { width: 640, height: 480 },
    private readonly alpha = 255,
  ) {}

  public toPNG(): Uint8Array {
    return this.bytes;
  }

  public getSize(): { width: number; height: number } {
    return this.size;
  }

  public toBitmap(): Uint8Array {
    return new Uint8Array([0, 0, 0, 0, 10, 20, 30, this.alpha]);
  }
}

const UNPAINTED_FULL_PAGE_PNG = "unpaintedPng";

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
  public snapshotNodes: FakeSnapshotNode[] = [];
  public childFrames: FakeFrame[] = [];
  public readonly frames = new FakeFrameGeometry();
  public frameDebugSessions: FakeFrameDebugSession[] | null = null;
  public readonly nonces = new Set<string>();
  public readonly resolvesRefs = true;
  // The child frame whose <iframe> holds focus in this document.
  // What the focused-frame script answers: "here", a child frame's id, or null for an <iframe>
  // whose frame has no recorded id.
  public focusedFrameId: FocusAnswer = "here";
  public runtimeSnapshotId: string | null = null;
  public ownerBindings = 0;
  // Scripts and CDP commands in the order they ran, for ordering checks.
  public readonly timeline: string[] = [];
  public enableFocusEmulation?: () => Promise<void>;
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
  public fullPageScreenshotData = "fullPagePng";
  public documentNodeId = 1;
  // Thrown by DOM.setFileInputFiles, as CDP does for an object whose document went away.
  public fileInputError: Error | null = null;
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
    public title: string,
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

  public async executeJavaScript(code: string): Promise<unknown> {
    this.scripts.push(code);
    const framing = answerFramingScript(this, code);
    if (framing.handled) {
      return framing.value;
    }
    if (code.includes("requestAnimationFrame") && this.paintDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.paintDelayMs));
    }
    if (code.includes("document.body.innerText")) {
      return this.bodyText;
    }
    if (code.includes("__PASEO_ARIA_SNAPSHOT__")) {
      return JSON.stringify(snapshotResult(this.snapshotNodes));
    }
    if (isFrameHitScript(code)) {
      return this.frames.hit(code);
    }
    if (isProjectionScript(code)) {
      return this.frames.project(code);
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

  public getChildFrames(): ChildFrame[] {
    return this.childFrames;
  }

  public async bindFrameOwners(): Promise<void> {
    this.ownerBindings += 1;
  }

  public async withFrameDebugSessions<T>(
    task: (sessions: FrameDebugSession[]) => Promise<T>,
  ): Promise<T> {
    if (!this.frameDebugSessions) {
      throw new Error("No frame debug sessions configured");
    }
    this.actions.push("frame-sessions:open");
    try {
      return await task(this.frameDebugSessions);
    } finally {
      this.actions.push("frame-sessions:close");
    }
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
    const unpainted = Buffer.from(png).equals(Buffer.from(UNPAINTED_FULL_PAGE_PNG, "base64"));
    return new FakeImage(png, { width: 390, height: 1200 }, unpainted ? 0 : 255);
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
    this.timeline.push(`page:${command}${params?.type ? `:${String(params.type)}` : ""}`);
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
      return { data: this.fullPageScreenshotData };
    }
    if (command === "Runtime.evaluate") {
      return { result: { objectId: "object-1" } };
    }
    if (command === "DOM.setFileInputFiles" && this.fileInputError) {
      throw this.fileInputError;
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

interface FakeSnapshotNode {
  role: string;
  name: string;
  tagName: string;
  ref?: string;
  attributes?: string[];
  // On an <iframe>: the id of the child frame its owner record names.
  frameId?: number;
  children?: unknown[];
}

interface FakePoint {
  x: number;
  y: number;
}

function isProjectionScript(code: string): boolean {
  return code.includes("const frameElement = frameOwnerFor(");
}

function isFrameHitScript(code: string): boolean {
  return code.includes("const local = geometry.toChild(point)");
}

function isFocusedFrameScript(code: string): boolean {
  return code.includes("frameIdOf(active)");
}

// Adds or removes a frame-location nonce the way the page-side script does.
function applyNonceScript(nonces: Set<string>, code: string): boolean {
  const match = code.match(/nonces\.(add|delete)\("([^"]+)"\)/);
  if (!match || !code.includes("__PASEO_BROWSER_FRAME_NONCES__")) {
    return false;
  }
  if (match[1] === "add") nonces.add(match[2]);
  else nonces.delete(match[2]);
  return true;
}

type FocusAnswer = number | "here" | null;

interface FramingWorld {
  // The snapshot id this document's ref runtime carries: the last walk's, until it navigates.
  runtimeSnapshotId: string | null;
  nonces: Set<string>;
  focusedFrameId: FocusAnswer;
  timeline: string[] | null;
}

// Answers the scripts every frame's document handles alike: frame-location nonces, the focused
// <iframe>, and recording each actionability check on the shared timeline.
function answerFramingScript(
  world: FramingWorld,
  code: string,
): { handled: true; value: unknown } | { handled: false } {
  if (applyNonceScript(world.nonces, code)) {
    return { handled: true, value: true };
  }
  if (code.includes("__PASEO_ARIA_SNAPSHOT__")) {
    world.runtimeSnapshotId = code.match(/const SNAPSHOT_ID = "([^"]+)"/)?.[1] ?? null;
  }
  if (code.includes("__PASEO_BROWSER_AUTOMATION__ || {}).snapshotId")) {
    return { handled: true, value: world.runtimeSnapshotId };
  }
  if (isFocusedFrameScript(code)) {
    return { handled: true, value: world.focusedFrameId };
  }
  if (code.includes("performance.now()")) {
    world.timeline?.push(`actionability:${code.match(/resolve\("(@e\d+)"/)?.[1] ?? "?"}`);
  }
  return { handled: false };
}

/**
 * The <iframe> elements of one frame's document, by the id of the frame each hosts: where each
 * child's content box sits in this frame's viewport. Answers the host's projection script the
 * way the page would.
 */
class FakeFrameGeometry {
  public readonly projections: string[] = [];
  private readonly origins = new Map<number, FakePoint>();
  private readonly failures: Array<{ reason: string; detail: string }> = [];
  // What the document shows under any point: the frame there and the point in its viewport.
  public frameUnderPoint: { frameId: number; point: FakePoint } | null = null;

  public hit(code: string): unknown {
    expect(code).toMatch(/const point = \{"x":\d+(\.\d+)?,"y":\d+(\.\d+)?\};/);
    return this.frameUnderPoint;
  }

  public place(frameId: number, origin: FakePoint): void {
    this.origins.set(frameId, origin);
  }

  public remove(frameId: number): void {
    this.origins.delete(frameId);
  }

  public obscureNext(detail: string): void {
    this.failures.push({ reason: "obscured", detail });
  }

  public failNext(reason: string, detail: string): void {
    this.failures.push({ reason, detail });
  }

  public project(code: string): unknown {
    this.projections.push(code);
    const frameId = Number(code.match(/const frameElement = frameOwnerFor\((\d+)\)/)?.[1]);
    const target = JSON.parse(code.match(/const target = (\{.*\});/)?.[1] ?? "null") as {
      point: FakePoint;
      rect: FakePoint & { width: number; height: number };
    };
    const origin = this.origins.get(frameId);
    if (!origin) {
      return { ok: false, reason: "stale_ref", detail: "frame element is gone" };
    }
    const failure = this.failures.shift();
    if (failure) {
      return { ok: false, ...failure };
    }
    return {
      ok: true,
      target: {
        point: { x: origin.x + target.point.x, y: origin.y + target.point.y },
        rect: { ...target.rect, x: origin.x + target.rect.x, y: origin.y + target.rect.y },
      },
    };
  }
}

/** A child frame of the fake tab, cross-origin or not: it only answers scripts run in it. */
class FakeFrame implements ChildFrame {
  public readonly scripts: string[] = [];
  public readonly frames = new FakeFrameGeometry();
  public readonly nonces = new Set<string>();
  public snapshotNodes: FakeSnapshotNode[] = [];
  public actionabilityResult: unknown = {
    ok: true,
    target: { point: { x: 15, y: 10 }, rect: { x: 5, y: 5, width: 20, height: 10 } },
  };
  public actionScriptResult: unknown = { ok: true };
  public evaluateInPage: ((script: string) => unknown) | null = null;
  // What the focused-frame script answers: "here", a child frame's id, or null for an <iframe>
  // whose frame has no recorded id.
  public focusedFrameId: FocusAnswer = "here";
  public runtimeSnapshotId: string | null = null;
  // What document.hasFocus() reports here.
  public hasFocus = false;
  // Whether element expressions evaluated over CDP in this frame's context find the element.
  public resolvesRefs = true;
  // Rejects every script from now on, as a destroyed frame does.
  public failure: Error | null = null;
  public timeline: string[] | null = null;

  public constructor(
    public readonly id: number,
    public readonly parentId: number | null,
    public readonly isOutOfProcess = false,
  ) {}

  public async executeJavaScript(code: string): Promise<unknown> {
    this.scripts.push(code);
    if (this.failure) {
      throw this.failure;
    }
    if (code === "document.hasFocus()") {
      return this.hasFocus;
    }
    const framing = answerFramingScript(this, code);
    if (framing.handled) {
      return framing.value;
    }
    if (isFrameHitScript(code)) {
      return this.frames.hit(code);
    }
    if (code.includes("__PASEO_ARIA_SNAPSHOT__")) {
      return JSON.stringify(snapshotResult(this.snapshotNodes));
    }
    if (isProjectionScript(code)) {
      return this.frames.project(code);
    }
    if (code.includes("performance.now()")) {
      return this.actionabilityResult;
    }
    if (code.includes("element.focus({ preventScroll: true })")) {
      return { focused: true };
    }
    if (code.includes("__PASEO_BROWSER_EVALUATE__")) {
      return this.evaluateInPage ? this.evaluateInPage(code) : { ok: true, resultJson: '"frame"' };
    }
    if (code.endsWith(") !== null")) {
      return this.resolvesRefs;
    }
    return this.actionScriptResult;
  }

  public ranScript(...parts: string[]): boolean {
    return this.scripts.some((script) => parts.every((part) => script.includes(part)));
  }
}

interface FakeWorld {
  readonly nonces: Set<string>;
  readonly resolvesRefs: boolean;
}

/**
 * A CDP session (the page's, or an out-of-process iframe's): each listed context is the main
 * world of one fake frame, which answers the frame-location nonce reads and element lookups.
 */
class FakeFrameDebugSession implements FrameDebugSession {
  public readonly commands: Array<{ command: string; params?: Record<string, unknown> }> = [];
  public readonly send: CdpCommandSender;
  public readonly contexts: FrameExecutionContext[];
  public failCommand: string | null = null;
  // What failCommand throws; a FrameGoneError stands for a session that detached mid-command.
  public failure: (command: string) => Error = (command) => new Error(`${command} failed`);
  public timeline: string[] | null = null;

  public constructor(
    private readonly worlds: Array<{ id: number; frameId: string; world: FakeWorld }>,
    private readonly name = "frame",
  ) {
    this.contexts = worlds.map(({ id, frameId }) => ({ id, frameId }));
    this.send = async (command, params) => {
      this.commands.push({ command, ...(params ? { params } : {}) });
      this.timeline?.push(
        `${this.name}:${command}${params?.type ? `:${String(params.type)}` : ""}`,
      );
      if (command === this.failCommand) {
        throw this.failure(command);
      }
      const world = this.worlds.find((entry) => entry.id === params?.contextId)?.world;
      if (command === "Runtime.evaluate" && String(params?.expression).includes("NONCES")) {
        return { result: { value: [...(world?.nonces ?? [])] } };
      }
      if (command === "Runtime.evaluate") {
        return world?.resolvesRefs
          ? { result: { objectId: "frame-object" } }
          : { result: { subtype: "null" } };
      }
      return {};
    };
  }

  public inputCommands() {
    return this.commands.filter((entry) => entry.command.startsWith("Input."));
  }

  public commandsBesidesLocating() {
    return this.commands.filter(
      (entry) =>
        !(
          entry.command === "Runtime.evaluate" &&
          String(entry.params?.expression).includes("NONCES")
        ),
    );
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
  const refs = nodes.flatMap((node) => (node.ref ? [node.ref] : []));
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
        ...(node.ref ? { ref: node.ref } : {}),
        ...(node.frameId === undefined ? {} : { frameId: node.frameId }),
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

  test("screenshot with fullPage captures the page content area through CDP", async () => {
    const browser = new BrowserAutomationHarness();

    const result = await browser.execute({
      command: "screenshot",
      args: { browserId: BROWSER_A, fullPage: true },
    });

    expect(result).toEqual({
      requestId: "req-screenshot",
      ok: true,
      result: {
        command: "screenshot",
        browserId: BROWSER_A,
        mimeType: "image/png",
        dataBase64: "fullPagePng",
        width: 390,
        height: 1200,
      },
    });
    expect(browser.tab.debugCommands).toEqual([
      { command: "Page.getLayoutMetrics" },
      {
        command: "Page.captureScreenshot",
        params: {
          format: "png",
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: 390, height: 1200, scale: 1 },
        },
      },
    ]);
    expect(browser.tab.actions).toEqual([
      "invalidate",
      "debug:Page.getLayoutMetrics",
      "debug:Page.captureScreenshot",
    ]);
  });

  test("screenshot with fullPage returns unsupported when CDP returns no image", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.fullPageScreenshotData = "";

    const result = await browser.execute({
      command: "screenshot",
      args: { browserId: BROWSER_A, fullPage: true },
    });

    expect(result).toEqual({
      requestId: "req-screenshot",
      ok: false,
      error: {
        code: "browser_unsupported",
        message: "browser_screenshot fullPage returned no data",
        retryable: false,
      },
    });
    expect(browser.tab.actions).toEqual([
      "invalidate",
      "debug:Page.getLayoutMetrics",
      "debug:Page.captureScreenshot",
    ]);
  });

  test("screenshot with fullPage retries UnknownVizError until the first CDP frame appears", async () => {
    vi.useFakeTimers();
    try {
      const browser = new BrowserAutomationHarness();
      browser.tab.fullPageCaptureFailuresBeforeSuccess = 1;

      const resultPromise = browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
      });
      await vi.advanceTimersByTimeAsync(200);

      await expect(resultPromise).resolves.toEqual({
        requestId: "req-screenshot",
        ok: true,
        result: {
          command: "screenshot",
          browserId: BROWSER_A,
          mimeType: "image/png",
          dataBase64: "fullPagePng",
          width: 390,
          height: 1200,
        },
      });
      expect(browser.tab.actions).toEqual([
        "invalidate",
        "debug:Page.getLayoutMetrics",
        "debug:Page.captureScreenshot",
        "invalidate",
        "debug:Page.getLayoutMetrics",
        "debug:Page.captureScreenshot",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("screenshot with fullPage waits for a CDP image with painted pixels", async () => {
    vi.useFakeTimers();
    try {
      const browser = new BrowserAutomationHarness();
      browser.tab.fullPageUnpaintedCapturesBeforePainted = 1;

      const resultPromise = browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
      });
      await vi.advanceTimersByTimeAsync(200);

      await expect(resultPromise).resolves.toMatchObject({
        ok: true,
        result: { command: "screenshot", dataBase64: "fullPagePng" },
      });
      expect(
        browser.tab.debugCommands.filter((entry) => entry.command === "Page.captureScreenshot"),
      ).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("screenshot with fullPage returns no-frame when the page never paints", async () => {
    vi.useFakeTimers();
    try {
      const browser = new BrowserAutomationHarness();
      browser.tab.fullPageUnpaintedCapturesBeforePainted = Number.POSITIVE_INFINITY;

      const resultPromise = browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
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
    } finally {
      vi.useRealTimers();
    }
  });

  test("screenshot with fullPage surfaces ordinary CDP capture errors", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.fullPageScreenshotThrows = true;
    browser.tab.fullPageScreenshotErrorMessage = "Debugger detached";

    await expect(
      browser.execute({
        command: "screenshot",
        args: { browserId: BROWSER_A, fullPage: true },
      }),
    ).rejects.toThrow("Debugger detached");
    expect(browser.tab.actions).toEqual([
      "invalidate",
      "debug:Page.getLayoutMetrics",
      "debug:Page.captureScreenshot",
    ]);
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
        {
          command: "DOM.setFileInputFiles",
          params: { objectId: "object-1", files: [canonicalFilePath] },
        },
        { command: "Runtime.releaseObject", params: { objectId: "object-1" } },
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("upload is stale when the document navigates before its files are set", async () => {
    await withWorkspaceFile("a.txt", async (workspaceRoot) => {
      const browser = new BrowserAutomationHarness();
      browser.tab.snapshotNodes = [
        { role: "textbox", tagName: "input", name: "Upload", ref: "@e1" },
      ];
      browser.tab.fileInputError = new Error("Cannot find context with specified id");
      await browser.snapshot();

      const result = await browser.execute(
        { command: "upload", args: { browserId: BROWSER_A, ref: "@e1", filePaths: ["a.txt"] } },
        { uploadRoot: workspaceRoot },
      );

      expect(result).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
      expect(browser.tab.debugCommands.at(-1)).toEqual({
        command: "Runtime.releaseObject",
        params: { objectId: "object-1" },
      });
    });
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

/** A tab whose page embeds a payment frame at (100, 200) and a nested frame inside it. */
function browserWithPaymentFrame() {
  const browser = new BrowserAutomationHarness();
  browser.tab.snapshotNodes = [
    { role: "button", tagName: "button", name: "Edit cart", ref: "@e1" },
    { role: "iframe", tagName: "iframe", name: "Payment", frameId: 7 },
  ];
  const payment = new FakeFrame(7, null, true);
  payment.snapshotNodes = [
    { role: "textbox", tagName: "input", name: "Card number", ref: "@e2" },
    { role: "combobox", tagName: "select", name: "Country", ref: "@e3" },
    { role: "button", tagName: "button", name: "Pay", ref: "@e4" },
    { role: "iframe", tagName: "iframe", name: "Verify", frameId: 8 },
  ];
  const verify = new FakeFrame(8, 7, true);
  verify.snapshotNodes = [{ role: "button", tagName: "button", name: "Confirm", ref: "@e5" }];
  browser.tab.childFrames = [verify, payment];
  browser.tab.frames.place(7, { x: 100, y: 200 });
  payment.frames.place(8, { x: 4, y: 6 });
  const sessions = {
    page: new FakeFrameDebugSession([{ id: 1, frameId: "MAIN", world: browser.tab }], "page"),
    payment: new FakeFrameDebugSession([{ id: 3, frameId: "PAYMENT", world: payment }], "payment"),
    verify: new FakeFrameDebugSession([{ id: 5, frameId: "VERIFY", world: verify }], "verify"),
  };
  browser.tab.frameDebugSessions = [sessions.page, sessions.payment, sessions.verify];
  return { browser, payment, verify, sessions };
}

function sessionMouseEvents(session: FakeFrameDebugSession) {
  return session.commands
    .filter((entry) => entry.command === "Input.dispatchMouseEvent")
    .map((entry) => ({ type: entry.params?.type, x: entry.params?.x, y: entry.params?.y }));
}

function mouseEvents(tab: FakeTab) {
  return tab.debugCommands
    .filter((entry) => entry.command === "Input.dispatchMouseEvent")
    .map((entry) => ({ type: entry.params?.type, x: entry.params?.x, y: entry.params?.y }));
}

async function withWorkspaceFile<T>(
  name: string,
  task: (workspaceRoot: string, filePath: string) => Promise<T>,
): Promise<T> {
  const tempRoot = mkdtempSync(joinPath(tmpdir(), "paseo-frame-upload-"));
  try {
    const workspaceRoot = joinPath(tempRoot, "workspace");
    mkdirSync(workspaceRoot, { recursive: true });
    const filePath = joinPath(workspaceRoot, name);
    writeFileSync(filePath, "file");
    writeFileSync(joinPath(tempRoot, "secret.txt"), "secret");
    return await task(workspaceRoot, realpathSync(filePath));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

describe("executeAutomationCommand in child frames", () => {
  test("snapshot binds frame owners and nests frame content under its iframe", async () => {
    const { browser } = browserWithPaymentFrame();

    const snapshot = await browser.snapshot();

    expect(browser.tab.ownerBindings).toBe(1);
    expect(snapshot).toMatchObject({
      ok: true,
      result: {
        snapshot: [
          '- document "Fixture"',
          '  - button "Edit cart" [ref=@e1]',
          '  - iframe "Payment"',
          '    - textbox "Card number" [ref=@e2]',
          '    - combobox "Country" [ref=@e3]',
          '    - button "Pay" [ref=@e4]',
          '    - iframe "Verify"',
          '      - button "Confirm" [ref=@e5]',
        ].join("\n"),
        truncated: false,
        stats: { refCount: 5 },
      },
    });
  });

  test("snapshot pairs the URL with the controls of the document it walked", async () => {
    const { browser, payment } = browserWithPaymentFrame();
    const walk = payment.executeJavaScript.bind(payment);
    let navigated = false;
    payment.executeJavaScript = async (code) => {
      if (code.includes("__PASEO_ARIA_SNAPSHOT__") && !navigated) {
        // The page navigates on its own while its frame is walked.
        navigated = true;
        browser.tab.loadedUrls.push("https://example.com/after");
        browser.tab.snapshotNodes = [
          { role: "button", tagName: "button", name: "Continue", ref: "@e1" },
        ];
        browser.tab.childFrames = [];
        browser.tab.runtimeSnapshotId = null;
      }
      return walk(code);
    };

    const snapshot = await browser.snapshot();

    expect(snapshot).toMatchObject({
      ok: true,
      result: {
        url: "https://example.com/after",
        snapshot: '- document "Fixture"\n  - button "Continue" [ref=@e1]',
      },
    });
  });

  test("snapshot asks for a retry when the page navigates during every walk of its frames", async () => {
    const { browser, payment } = browserWithPaymentFrame();
    const walk = payment.executeJavaScript.bind(payment);
    payment.executeJavaScript = async (code) => {
      if (code.includes("__PASEO_ARIA_SNAPSHOT__")) {
        browser.tab.runtimeSnapshotId = null;
      }
      return walk(code);
    };

    const snapshot = await browser.snapshot();

    expect(snapshot).toMatchObject({
      ok: false,
      error: { code: "browser_timeout", retryable: true },
    });
  });

  test("snapshot bounds the title it returns beside the snapshot", async () => {
    const { browser } = browserWithPaymentFrame();
    browser.tab.title = "T".repeat(4_096);

    const snapshot = await browser.snapshot();

    expect(snapshot).toMatchObject({ ok: true, result: { title: "T".repeat(1_000) } });
  });

  test("click checks the ref in its frame and clicks through that frame's own CDP target", async () => {
    const { browser, payment, sessions } = browserWithPaymentFrame();
    await browser.snapshot();

    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });

    expect(click).toEqual({
      requestId: "req-click",
      ok: true,
      result: { command: "click", browserId: BROWSER_A, ref: "@e4", x: 115, y: 210 },
    });
    expect(payment.ranScript("performance.now()", 'resolve("@e4"')).toBe(true);
    expect(containsScript(browser.tab, "performance.now()")).toBe(false);
    // The parent finds the <iframe> by the frame's id in its owner record, not by window.frames.
    expect(browser.tab.frames.projections).toEqual([
      expect.stringContaining("const frameElement = frameOwnerFor(7);"),
    ]);
    expect(sessionMouseEvents(sessions.payment)).toEqual([
      { type: "mouseMoved", x: 15, y: 10 },
      { type: "mousePressed", x: 15, y: 10 },
      { type: "mouseReleased", x: 15, y: 10 },
    ]);
    expect(mouseEvents(browser.tab)).toEqual([]);
    expect(payment.nonces.size).toBe(0);
    expect(browser.tab.focusGuardEvents).toEqual(["acquire", "release"]);
    expect(browser.tab.actions).toEqual([
      "debug:Emulation.setFocusEmulationEnabled",
      "frame-sessions:open",
      "frame-sessions:close",
    ]);
  });

  test("pointer input enables focus emulation through the tab, which covers its frames", async () => {
    const { browser } = browserWithPaymentFrame();
    browser.tab.enableFocusEmulation = async () => {
      browser.tab.actions.push("focus-emulation");
    };
    await browser.snapshot();

    await browser.execute({ command: "click", args: { browserId: BROWSER_A, ref: "@e4" } });

    expect(browser.tab.actions).toEqual([
      "focus-emulation",
      "frame-sessions:open",
      "frame-sessions:close",
    ]);
  });

  test("hover in a nested out-of-process frame goes to the innermost frame's target", async () => {
    const { browser, verify, sessions } = browserWithPaymentFrame();
    verify.actionabilityResult = {
      ok: true,
      target: { point: { x: 1, y: 2 }, rect: { x: 0, y: 0, width: 2, height: 4 } },
    };
    await browser.snapshot();

    const hover = await browser.execute({
      command: "hover",
      args: { browserId: BROWSER_A, ref: "@e5" },
    });

    expect(hover).toMatchObject({ ok: true, result: { x: 105, y: 208 } });
    expect(sessionMouseEvents(sessions.verify)).toEqual([{ type: "mouseMoved", x: 1, y: 2 }]);
    expect(sessionMouseEvents(sessions.payment)).toEqual([]);
  });

  test("overlapping commands on one frame each find its target", async () => {
    const { browser, payment, sessions } = browserWithPaymentFrame();
    await browser.snapshot();

    const [click, hover] = await Promise.all([
      browser.execute({ command: "click", args: { browserId: BROWSER_A, ref: "@e4" } }),
      browser.execute({ command: "hover", args: { browserId: BROWSER_A, ref: "@e2" } }),
    ]);

    expect(click).toMatchObject({ ok: true });
    expect(hover).toMatchObject({ ok: true });
    expect(sessionMouseEvents(sessions.payment)).toHaveLength(4);
    expect(payment.nonces.size).toBe(0);
  });

  test("a same-process frame takes pointer input through the page at main-frame coordinates", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = [
      { role: "iframe", tagName: "iframe", name: "Same site", frameId: 9 },
    ];
    const sameSite = new FakeFrame(9, null, false);
    sameSite.snapshotNodes = [{ role: "button", tagName: "button", name: "Save", ref: "@e1" }];
    browser.tab.childFrames = [sameSite];
    browser.tab.frames.place(9, { x: 30, y: 40 });
    await browser.snapshot();

    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e1" },
    });

    expect(click).toMatchObject({ ok: true, result: { x: 45, y: 50 } });
    expect(mouseEvents(browser.tab)).toEqual([
      { type: "mouseMoved", x: 45, y: 50 },
      { type: "mousePressed", x: 45, y: 50 },
      { type: "mouseReleased", x: 45, y: 50 },
    ]);
  });

  test("a frame transformed beyond 2D is refused before any input", async () => {
    const { browser, sessions } = browserWithPaymentFrame();
    browser.tab.frames.failNext("unsupported", "frame transform cannot be mapped");
    await browser.snapshot();

    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });

    expect(click).toMatchObject({ ok: false, error: { code: "browser_unsupported" } });
    expect(sessionMouseEvents(sessions.payment)).toEqual([]);
  });

  test("drag presses the source before resolving the drop target, then releases on it", async () => {
    const { browser, payment, sessions } = browserWithPaymentFrame();
    const timeline: string[] = [];
    payment.timeline = timeline;
    sessions.payment.timeline = timeline;
    await browser.snapshot();
    payment.actionabilityResult = {
      ok: true,
      target: { point: { x: 20, y: 30 }, rect: { x: 10, y: 20, width: 20, height: 20 } },
    };

    const drag = await browser.execute({
      command: "drag",
      args: { browserId: BROWSER_A, sourceRef: "@e2", targetRef: "@e4" },
    });

    expect(drag).toMatchObject({
      ok: true,
      result: { sourceX: 120, sourceY: 230, targetX: 120, targetY: 230 },
    });
    expect(timeline.filter((entry) => !entry.includes("Runtime.evaluate"))).toEqual([
      "actionability:@e2",
      "payment:Input.dispatchMouseEvent:mouseMoved",
      "payment:Input.dispatchMouseEvent:mousePressed",
      "actionability:@e4",
      "payment:Input.dispatchMouseEvent:mouseMoved",
      "payment:Input.dispatchMouseEvent:mouseMoved",
      "payment:Input.dispatchMouseEvent:mouseReleased",
    ]);
    expect(browser.tab.focusGuardEvents).toEqual(["acquire", "release"]);
    expect(payment.ranScript("releasePointerCapture(1)")).toBe(false);
  });

  test("drag checks the drop target before pressing, so a removed one costs no input", async () => {
    const { browser, payment, sessions } = browserWithPaymentFrame();
    await browser.snapshot();
    payment.resolvesRefs = false;

    const drag = await browser.execute({
      command: "drag",
      args: { browserId: BROWSER_A, sourceRef: "@e2", targetRef: "@e4" },
    });

    expect(drag).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(sessionMouseEvents(sessions.payment)).toEqual([]);
    expect(payment.ranScript("performance.now()")).toBe(false);
  });

  test("drag releases outside the viewport when the drop target goes stale after the press", async () => {
    const { browser, payment, sessions } = browserWithPaymentFrame();
    await browser.snapshot();
    let checks = 0;
    const live = payment.actionabilityResult;
    payment.executeJavaScript = ((original) => async (code: string) => {
      if (code.includes("performance.now()")) {
        checks += 1;
        return checks === 1 ? live : { ok: false, reason: "stale_ref" };
      }
      return original(code);
    })(payment.executeJavaScript.bind(payment));

    const drag = await browser.execute({
      command: "drag",
      args: { browserId: BROWSER_A, sourceRef: "@e2", targetRef: "@e4" },
    });

    expect(drag).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    // Pointer capture is released in the source's document, then the button off the source, so
    // the source gets no click.
    expect(payment.ranScript("releasePointerCapture(1)")).toBe(true);
    expect(sessionMouseEvents(sessions.payment)).toEqual([
      { type: "mouseMoved", x: 15, y: 10 },
      { type: "mousePressed", x: 15, y: 10 },
      { type: "mouseReleased", x: -1, y: -1 },
    ]);
  });

  test("drag between frames in different processes is refused without input", async () => {
    const { browser, sessions } = browserWithPaymentFrame();
    await browser.snapshot();

    const drag = await browser.execute({
      command: "drag",
      args: { browserId: BROWSER_A, sourceRef: "@e1", targetRef: "@e4" },
    });

    expect(drag).toMatchObject({ ok: false, error: { code: "browser_unsupported" } });
    expect(mouseEvents(browser.tab)).toEqual([]);
    expect(sessionMouseEvents(sessions.payment)).toEqual([]);
  });

  test("scroll with a frame ref wheels on that frame's target", async () => {
    const { browser, sessions } = browserWithPaymentFrame();
    await browser.snapshot();

    const scroll = await browser.execute({
      command: "scroll",
      args: { browserId: BROWSER_A, ref: "@e2", deltaX: 0, deltaY: 300 },
    });

    expect(scroll).toMatchObject({ ok: true, result: { ref: "@e2", x: 115, y: 210 } });
    expect(sessionMouseEvents(sessions.payment)).toEqual([{ type: "mouseWheel", x: 15, y: 10 }]);
    expect(mouseEvents(browser.tab)).toEqual([]);
  });

  test("scroll without a ref binds owners and wheels the frame under the viewport center", async () => {
    const { browser, sessions } = browserWithPaymentFrame();
    browser.tab.frames.frameUnderPoint = { frameId: 7, point: { x: 50, y: 60 } };

    const scroll = await browser.execute({
      command: "scroll",
      args: { browserId: BROWSER_A, deltaX: 0, deltaY: 120 },
    });

    expect(browser.tab.ownerBindings).toBe(1);
    expect(scroll).toMatchObject({ ok: true, result: { x: 640, y: 400, deltaY: 120 } });
    expect(sessionMouseEvents(sessions.payment)).toEqual([{ type: "mouseWheel", x: 50, y: 60 }]);
    expect(mouseEvents(browser.tab)).toEqual([]);
  });

  test("scroll without a ref wheels the page when no frame content is under the center", async () => {
    const { browser, sessions } = browserWithPaymentFrame();

    await browser.execute({
      command: "scroll",
      args: { browserId: BROWSER_A, deltaX: 0, deltaY: 120 },
    });

    expect(mouseEvents(browser.tab)).toEqual([{ type: "mouseWheel", x: 640, y: 400 }]);
    expect(sessionMouseEvents(sessions.payment)).toEqual([]);
  });

  test("click is stale when the frame's own CDP target is gone", async () => {
    const { browser, sessions } = browserWithPaymentFrame();
    browser.tab.frameDebugSessions = [sessions.page, sessions.verify];
    await browser.snapshot();

    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });

    expect(click).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(mouseEvents(browser.tab)).toEqual([]);
    expect(sessionMouseEvents(sessions.verify)).toEqual([]);
    expect(browser.tab.focusGuardEvents).toEqual(["acquire", "release"]);
  });

  test("click retries while the parent page covers or hides the frame", async () => {
    const { browser, sessions } = browserWithPaymentFrame();
    browser.tab.frames.obscureNext("covered");
    browser.tab.frames.obscureNext("frame is not visible");
    await browser.snapshot();

    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });

    expect(click).toMatchObject({ ok: true, result: { x: 115, y: 210 } });
    expect(browser.tab.frames.projections).toHaveLength(3);
    expect(sessionMouseEvents(sessions.payment)).toHaveLength(3);
  });

  test("fill and select change the element inside the frame that owns it", async () => {
    const { browser, payment } = browserWithPaymentFrame();
    await browser.snapshot();

    const fill = await browser.execute({
      command: "fill",
      args: { browserId: BROWSER_A, ref: "@e2", value: "4242 4242" },
    });
    const select = await browser.execute({
      command: "select",
      args: { browserId: BROWSER_A, ref: "@e3", value: "KR" },
    });

    expect(fill).toMatchObject({ ok: true, result: { command: "fill", ref: "@e2" } });
    expect(select).toMatchObject({
      ok: true,
      result: { command: "select", ref: "@e3", value: "KR" },
    });
    expect(payment.ranScript('"4242 4242"', 'resolve("@e2"')).toBe(true);
    expect(payment.ranScript('"KR"', 'resolve("@e3"')).toBe(true);
    expect(containsScript(browser.tab, '"4242 4242"')).toBe(false);
    expect(containsScript(browser.tab, '"KR"')).toBe(false);
  });

  test("type and keypress in an out-of-process frame go to that frame's target", async () => {
    const { browser, payment, sessions } = browserWithPaymentFrame();
    await browser.snapshot();

    const typed = await browser.execute({
      command: "type",
      args: { browserId: BROWSER_A, ref: "@e2", text: "4242" },
    });
    const pressed = await browser.execute({
      command: "keypress",
      args: { browserId: BROWSER_A, ref: "@e2", key: "/" },
    });

    expect(typed).toMatchObject({ ok: true, result: { ref: "@e2", x: 115, y: 210 } });
    expect(pressed).toMatchObject({ ok: true, result: { ref: "@e2", key: "/" } });
    expect(payment.ranScript("element.focus({ preventScroll: true })", 'resolve("@e2"')).toBe(true);
    expect(containsScript(browser.tab, "element.focus({ preventScroll: true })")).toBe(false);
    expect(browser.tab.insertedText).toEqual([]);
    expect(browser.tab.inputEvents).toEqual([]);
    expect(sessions.payment.inputCommands()).toEqual([
      { command: "Input.insertText", params: { text: "4242" } },
      {
        command: "Input.dispatchKeyEvent",
        params: {
          type: "keyDown",
          key: "/",
          code: "Slash",
          windowsVirtualKeyCode: 191,
          text: "/",
          unmodifiedText: "/",
        },
      },
      {
        command: "Input.dispatchKeyEvent",
        params: { type: "keyUp", key: "/", code: "Slash", windowsVirtualKeyCode: 191 },
      },
    ]);
    expect(mouseEvents(browser.tab)).toEqual([]);
  });

  test("type and keypress without a ref go to the out-of-process frame that holds focus", async () => {
    const { browser, sessions } = browserWithPaymentFrame();
    browser.tab.focusedFrameId = 7;

    const typed = await browser.execute({
      command: "type",
      args: { browserId: BROWSER_A, text: "Z" },
    });
    const pressed = await browser.execute({
      command: "keypress",
      args: { browserId: BROWSER_A, key: "Z" },
    });

    expect(typed).toMatchObject({ ok: true, result: { command: "type" } });
    expect(pressed).toMatchObject({ ok: true, result: { command: "keypress", key: "Z" } });
    expect(browser.tab.ownerBindings).toBe(2);
    expect(browser.tab.insertedText).toEqual([]);
    expect(browser.tab.inputEvents).toEqual([]);
    expect(sessions.payment.inputCommands().map((entry) => entry.params)).toEqual([
      { text: "Z" },
      expect.objectContaining({ type: "keyDown", key: "Z", code: "KeyZ" }),
      expect.objectContaining({ type: "keyUp", key: "Z", code: "KeyZ" }),
    ]);
  });

  test("type without a ref finds a focused frame the page cannot see, inside a closed shadow root", async () => {
    const { browser, payment, sessions } = browserWithPaymentFrame();
    // The page's active element is a closed shadow host; only the frame reports focus.
    payment.hasFocus = true;

    const typed = await browser.execute({
      command: "type",
      args: { browserId: BROWSER_A, text: "Z" },
    });

    expect(typed).toMatchObject({ ok: true });
    expect(browser.tab.insertedText).toEqual([]);
    expect(sessions.payment.inputCommands()).toEqual([
      { command: "Input.insertText", params: { text: "Z" } },
    ]);
  });

  test("type and keypress without a ref refuse to guess when the focused frame cannot be named", async () => {
    const { browser, sessions } = browserWithPaymentFrame();
    browser.tab.focusedFrameId = null;

    const typed = await browser.execute({
      command: "type",
      args: { browserId: BROWSER_A, text: "Z" },
    });
    const pressed = await browser.execute({
      command: "keypress",
      args: { browserId: BROWSER_A, key: "Z" },
    });

    for (const result of [typed, pressed]) {
      expect(result).toMatchObject({
        ok: false,
        error: { code: "browser_timeout", retryable: true },
      });
    }
    expect(browser.tab.insertedText).toEqual([]);
    expect(browser.tab.inputEvents).toEqual([]);
    expect(sessions.payment.inputCommands()).toEqual([]);
  });

  test("click is stale when the frame's session detaches between lookup and input", async () => {
    const { browser, sessions } = browserWithPaymentFrame();
    sessions.payment.failCommand = "Input.dispatchMouseEvent";
    sessions.payment.failure = () => new FrameGoneError(new Error("No session with given id"));
    await browser.snapshot();

    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });

    expect(click).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(browser.tab.focusGuardEvents).toEqual(["acquire", "release"]);
  });

  test("type and keypress without a ref use the page's input while the main frame holds focus", async () => {
    const { browser, sessions } = browserWithPaymentFrame();

    await browser.execute({ command: "type", args: { browserId: BROWSER_A, text: "hi" } });
    await browser.execute({ command: "keypress", args: { browserId: BROWSER_A, key: "Tab" } });

    expect(browser.tab.insertedText).toEqual(["hi"]);
    expect(browser.tab.inputEvents.map((event) => event.type)).toEqual(["keyDown", "keyUp"]);
    expect(sessions.payment.inputCommands()).toEqual([]);
  });

  test("keypress refuses a key it cannot spell out for an out-of-process frame", async () => {
    const { browser, payment, sessions } = browserWithPaymentFrame();
    await browser.snapshot();

    const pressed = await browser.execute({
      command: "keypress",
      args: { browserId: BROWSER_A, ref: "@e2", key: "MediaPlayPause" },
    });

    expect(pressed).toMatchObject({ ok: false, error: { code: "browser_unsupported" } });
    expect(sessions.payment.inputCommands()).toEqual([]);
    expect(payment.ranScript("element.focus({ preventScroll: true })")).toBe(false);
  });

  test("type and keypress in a same-process frame focus it and use the page's input", async () => {
    const browser = new BrowserAutomationHarness();
    browser.tab.snapshotNodes = [
      { role: "iframe", tagName: "iframe", name: "Same site", frameId: 9 },
    ];
    const sameSite = new FakeFrame(9, null, false);
    sameSite.snapshotNodes = [{ role: "textbox", tagName: "input", name: "Note", ref: "@e1" }];
    browser.tab.childFrames = [sameSite];
    browser.tab.frames.place(9, { x: 30, y: 40 });
    await browser.snapshot();

    const typed = await browser.execute({
      command: "type",
      args: { browserId: BROWSER_A, ref: "@e1", text: "hi" },
    });
    const pressed = await browser.execute({
      command: "keypress",
      args: { browserId: BROWSER_A, ref: "@e1", key: "Tab" },
    });

    expect(typed).toMatchObject({ ok: true, result: { ref: "@e1" } });
    expect(pressed).toMatchObject({ ok: true, result: { ref: "@e1", key: "Tab" } });
    expect(sameSite.ranScript("element.focus({ preventScroll: true })", 'resolve("@e1"')).toBe(
      true,
    );
    expect(browser.tab.insertedText).toEqual(["hi"]);
    expect(browser.tab.inputEvents.map((event) => event.type)).toEqual(["keyDown", "keyUp"]);
  });

  test("type into an out-of-process frame whose target is gone reports a stale ref", async () => {
    const { browser, sessions } = browserWithPaymentFrame();
    await browser.snapshot();
    browser.tab.frameDebugSessions = [sessions.page];

    const typed = await browser.execute({
      command: "type",
      args: { browserId: BROWSER_A, ref: "@e2", text: "4242" },
    });

    expect(typed).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(browser.tab.insertedText).toEqual([]);
  });

  test("evaluate with a frame ref runs in that frame without eval and passes the element", async () => {
    const { browser, payment } = browserWithPaymentFrame();
    const frameRuntime = {
      __PASEO_BROWSER_AUTOMATION__: {
        resolve: (ref: string) => ({ ok: true, element: { id: `card-for-${ref}` } }),
      },
    };
    payment.evaluateInPage = pageRunningInjectedScripts({
      allowEval: false,
      globals: { window: frameRuntime },
    });
    await browser.snapshot();

    const result = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, ref: "@e2", function: "(element) => element.id" },
    });

    expect(result).toEqual({
      requestId: "req-evaluate",
      ok: true,
      result: {
        command: "evaluate",
        browserId: BROWSER_A,
        resultJson: '"card-for-@e2"',
        truncated: false,
      },
    });
    expect(containsScript(browser.tab, "__PASEO_BROWSER_EVALUATE__")).toBe(false);
  });

  test("evaluate is stale when its frame is destroyed or navigates mid-call", async () => {
    const { browser, payment } = browserWithPaymentFrame();
    await browser.snapshot();
    payment.evaluateInPage = () => {
      throw new Error("Script failed to execute");
    };
    payment.resolvesRefs = false;

    const navigated = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, ref: "@e2", function: "(element) => element.value" },
    });
    payment.failure = new FrameGoneError();
    const destroyed = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, ref: "@e2", function: "(element) => element.value" },
    });

    expect(navigated).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(destroyed).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
  });

  test("evaluate keeps a failure in a live frame as a page error", async () => {
    const { browser, payment } = browserWithPaymentFrame();
    await browser.snapshot();
    payment.evaluateInPage = () => {
      throw new Error("Script failed to execute");
    };

    const result = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, ref: "@e2", function: "(element) => element.value" },
    });

    expect(result).toMatchObject({ ok: false, error: { code: "browser_unknown_error" } });
  });

  test("evaluate without a ref still runs in the main frame", async () => {
    const { browser, payment } = browserWithPaymentFrame();
    await browser.snapshot();

    await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, function: "() => document.title" },
    });

    expect(containsScript(browser.tab, "__PASEO_BROWSER_EVALUATE__")).toBe(true);
    expect(payment.ranScript("__PASEO_BROWSER_EVALUATE__")).toBe(false);
  });

  test("refs in a frame that was removed are stale and send no input", async () => {
    const { browser, payment } = browserWithPaymentFrame();
    await browser.snapshot();
    browser.tab.childFrames = [];

    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });
    const evaluate = await browser.execute({
      command: "evaluate",
      args: { browserId: BROWSER_A, ref: "@e2", function: "(element) => element.value" },
    });

    expect(click).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(evaluate).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(payment.scripts.filter((script) => !script.includes("__PASEO_ARIA_SNAPSHOT__"))).toEqual(
      [],
    );
    expect(mouseEvents(browser.tab)).toEqual([]);
  });

  test("refs in a frame that is destroyed mid-command are stale", async () => {
    const { browser, payment } = browserWithPaymentFrame();
    await browser.snapshot();
    payment.failure = new FrameGoneError();

    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });
    const fill = await browser.execute({
      command: "fill",
      args: { browserId: BROWSER_A, ref: "@e2", value: "x" },
    });

    expect(click).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(fill).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
  });

  test("refs in a frame whose document navigated are stale", async () => {
    const { browser, payment } = browserWithPaymentFrame();
    await browser.snapshot();
    payment.actionabilityResult = {
      ok: false,
      reason: "stale_ref",
      detail: "ref no longer resolves",
    };
    payment.actionScriptResult = { ok: false, reason: "stale_ref" };

    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });
    const fill = await browser.execute({
      command: "fill",
      args: { browserId: BROWSER_A, ref: "@e2", value: "x" },
    });

    expect(click).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(fill).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(mouseEvents(browser.tab)).toEqual([]);
  });

  test("refs are stale when the iframe element left its parent document", async () => {
    const { browser } = browserWithPaymentFrame();
    await browser.snapshot();
    browser.tab.frames.remove(7);

    const click = await browser.execute({
      command: "click",
      args: { browserId: BROWSER_A, ref: "@e4" },
    });

    expect(click).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    expect(mouseEvents(browser.tab)).toEqual([]);
  });

  test("upload resolves the frame's file input in the context that renders it, then releases it", async () => {
    await withWorkspaceFile("receipt.pdf", async (workspaceRoot, filePath) => {
      const { browser, payment } = browserWithPaymentFrame();
      const other = new FakeFrame(11, 7, false);
      const pageSession = new FakeFrameDebugSession([
        { id: 1, frameId: "MAIN", world: browser.tab },
      ]);
      const frameSession = new FakeFrameDebugSession([
        { id: 3, frameId: "OTHER", world: other },
        { id: 4, frameId: "PAYMENT", world: payment },
      ]);
      browser.tab.frameDebugSessions = [pageSession, frameSession];
      await browser.snapshot();

      const result = await browser.execute(
        {
          command: "upload",
          args: { browserId: BROWSER_A, ref: "@e2", filePaths: ["receipt.pdf"] },
        },
        { uploadRoot: workspaceRoot },
      );

      expect(result).toEqual({
        requestId: "req-upload",
        ok: true,
        result: { command: "upload", browserId: BROWSER_A, ref: "@e2", filePaths: [filePath] },
      });
      expect(frameSession.commandsBesidesLocating()).toEqual([
        {
          command: "Runtime.evaluate",
          params: {
            expression: expect.stringContaining('resolve("@e2"'),
            contextId: 4,
            objectGroup: "paseo-browser-automation",
            returnByValue: false,
          },
        },
        {
          command: "DOM.setFileInputFiles",
          params: { objectId: "frame-object", files: [filePath] },
        },
        { command: "Runtime.releaseObject", params: { objectId: "frame-object" } },
      ]);
      expect(pageSession.commandsBesidesLocating()).toEqual([]);
      expect(browser.tab.debugCommands).toEqual([]);
      expect(payment.nonces.size).toBe(0);
      expect(browser.tab.actions).toEqual(["frame-sessions:open", "frame-sessions:close"]);
    });
  });

  test("upload releases the element even when setting its files fails", async () => {
    await withWorkspaceFile("receipt.pdf", async (workspaceRoot) => {
      const { browser, sessions } = browserWithPaymentFrame();
      sessions.payment.failCommand = "DOM.setFileInputFiles";
      await browser.snapshot();

      await expect(
        browser.execute(
          {
            command: "upload",
            args: { browserId: BROWSER_A, ref: "@e2", filePaths: ["receipt.pdf"] },
          },
          { uploadRoot: workspaceRoot },
        ),
      ).rejects.toThrow("DOM.setFileInputFiles failed");
      expect(sessions.payment.commandsBesidesLocating().at(-1)).toEqual({
        command: "Runtime.releaseObject",
        params: { objectId: "frame-object" },
      });
    });
  });

  test("upload into a frame is stale when its session detaches after the lookup", async () => {
    await withWorkspaceFile("receipt.pdf", async (workspaceRoot) => {
      const { browser, sessions } = browserWithPaymentFrame();
      sessions.payment.failCommand = "DOM.setFileInputFiles";
      sessions.payment.failure = () => new FrameGoneError(new Error("No session with given id"));
      await browser.snapshot();

      const result = await browser.execute(
        {
          command: "upload",
          args: { browserId: BROWSER_A, ref: "@e2", filePaths: ["receipt.pdf"] },
        },
        { uploadRoot: workspaceRoot },
      );

      expect(result).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
    });
  });

  test("upload into a frame is stale when no session renders the frame", async () => {
    await withWorkspaceFile("a.txt", async (workspaceRoot) => {
      const { browser, sessions } = browserWithPaymentFrame();
      browser.tab.frameDebugSessions = [sessions.page];
      await browser.snapshot();

      const result = await browser.execute(
        { command: "upload", args: { browserId: BROWSER_A, ref: "@e2", filePaths: ["a.txt"] } },
        { uploadRoot: workspaceRoot },
      );

      expect(result).toMatchObject({ ok: false, error: { code: "browser_stale_ref" } });
      expect(sessions.page.commandsBesidesLocating()).toEqual([]);
    });
  });

  test("upload into a frame rejects files outside the workspace before touching the frame", async () => {
    await withWorkspaceFile("a.txt", async (workspaceRoot) => {
      const { browser, payment } = browserWithPaymentFrame();
      await browser.snapshot();
      const scriptsBefore = payment.scripts.length;

      const result = await browser.execute(
        {
          command: "upload",
          args: { browserId: BROWSER_A, ref: "@e2", filePaths: ["../secret.txt"] },
        },
        { uploadRoot: workspaceRoot },
      );

      expect(result).toMatchObject({ ok: false, error: { code: "browser_unsupported" } });
      expect(payment.scripts).toHaveLength(scriptsBefore);
      expect(browser.tab.actions).toEqual([]);
    });
  });
});
