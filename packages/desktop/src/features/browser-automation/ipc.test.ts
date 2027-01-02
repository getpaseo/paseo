import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test, vi } from "vitest";
import { executeAutomationCommand, type BrowserRegistry, type TabImage } from "./service.js";
import { adaptWebContents, HostSnapshotEngineRegistry } from "./ipc.js";
import type { IsolatedKeyboardInputEvent } from "./trusted-input.js";

class FakeImage implements TabImage {
  public toPNG(): Uint8Array {
    return new Uint8Array([137, 80, 78, 71]);
  }

  public getSize(): { width: number; height: number } {
    return { width: 640, height: 480 };
  }
}

class FakeDebugger {
  public attachedProtocolVersions: string[] = [];
  public commands: Array<{ command: string; params: Record<string, unknown> }> = [];
  public blockCommands = false;
  public readonly blockedCommandNames = new Set<string>();
  public readonly failedCommandNames = new Set<string>();
  public readonly failedCommandErrors = new Map<string, Error>();
  public readonly promptDialogs: unknown[] = [];
  public failPromptDrain = false;
  public beforeCommand: ((command: string) => void) | null = null;
  public runtimeEvaluateResult: ((expression: string) => unknown) | null = null;
  private messageListener:
    | ((event: unknown, method: string, params?: Record<string, unknown>) => void)
    | null = null;
  private detachListener: (() => void) | null = null;
  private readonly blockedCommands: Array<() => void> = [];

  public isAttached(): boolean {
    return this.attachedProtocolVersions.length > 0;
  }

  public attach(protocolVersion?: string): void {
    this.attachedProtocolVersions.push(protocolVersion ?? "");
  }

  public async sendCommand(command: string, params?: Record<string, unknown>): Promise<unknown> {
    this.commands.push({ command, params: params ?? {} });
    this.beforeCommand?.(command);
    const commandError = this.failedCommandErrors.get(command);
    if (commandError) {
      throw commandError;
    }
    if (this.failedCommandNames.has(command)) {
      throw new Error(`${command} failed`);
    }
    if (this.blockCommands || this.blockedCommandNames.has(command)) {
      await new Promise<void>((resolve) => {
        this.blockedCommands.push(resolve);
      });
    }
    if (command === "Runtime.evaluate" && typeof params?.expression === "string") {
      if (params.expression.includes("state.prompts.splice(0)")) {
        if (this.failPromptDrain) {
          throw new Error("execution context destroyed");
        }
        return { result: { value: this.promptDialogs.splice(0) } };
      }
      const customResult = this.runtimeEvaluateResult?.(params.expression);
      if (customResult !== undefined) {
        return customResult;
      }
      return { result: { value: true } };
    }
    return { ok: true };
  }

  public on(
    event: "message" | "detach",
    listener:
      | ((event: unknown, method: string, params?: Record<string, unknown>) => void)
      | (() => void),
  ): void {
    if (event === "detach") {
      this.detachListener = listener;
      return;
    }
    this.messageListener = listener;
  }

  public emitMessage(method: string, params?: Record<string, unknown>): void {
    if (!this.messageListener) {
      throw new Error("Debugger message listener was not registered");
    }
    this.messageListener({}, method, params);
  }

  public emitDetach(): void {
    this.attachedProtocolVersions.length = 0;
    this.detachListener?.();
  }

  public finishNextCommand(): void {
    const resolve = this.blockedCommands.shift();
    if (!resolve) {
      throw new Error("No command is blocked");
    }
    resolve();
  }
}

type ConsoleMessageListener = (
  event: unknown,
  level: unknown,
  message: unknown,
  line: unknown,
  sourceId: unknown,
) => void;

type DidStartNavigationListener = (
  event: unknown,
  url: string,
  isSameDocument: boolean,
  isMainFrame: boolean,
) => void;

class FakeWebContents {
  public backgroundThrottling = true;
  public getBackgroundThrottling(): boolean {
    return this.backgroundThrottling;
  }
  public setBackgroundThrottling(allowed: boolean): void {
    if (this.destroyed) throw new Error("Object has been destroyed");
    this.backgroundThrottling = allowed;
  }
  public readonly debugger = new FakeDebugger();
  public readonly inputEvents: IsolatedKeyboardInputEvent[] = [];
  public readonly loadedUrls: string[] = [];
  public frameListener: ((image: TabImage) => void) | null = null;
  public endedFrameSubscriptions = 0;
  public readonly invalidations: string[] = [];
  private readonly events = new EventEmitter();
  public readonly destroyedListeners = new Set<() => void>();
  public url = "https://example.com";
  public destroyed = false;
  public mainFrame:
    | {
        readonly framesInSubtree: ReadonlyArray<{
          executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
        }>;
      }
    | undefined;

  public constructor(private readonly webContentsId: number) {}

  public get id(): number {
    if (this.destroyed) {
      throw new TypeError("Object has been destroyed");
    }
    return this.webContentsId;
  }

  public getURL(): string {
    if (this.destroyed) {
      throw new TypeError("Object has been destroyed");
    }
    return this.url;
  }

  public getTitle(): string {
    return "Example";
  }

  public canGoBack(): boolean {
    return false;
  }

  public canGoForward(): boolean {
    return false;
  }

  public isLoading(): boolean {
    return false;
  }

  public isDestroyed(): boolean {
    return this.destroyed;
  }

  public executeJavaScript = async (_code: string): Promise<unknown> => true;

  public async loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url);
  }

  public goBack(): void {}

  public goForward(): void {}

  public reload(): void {}

  public beginFrameSubscription(onlyDirty: boolean, callback: (image: TabImage) => void): void {
    expect(onlyDirty).toBe(false);
    this.frameListener = callback;
  }

  public endFrameSubscription(): void {
    this.frameListener = null;
    this.endedFrameSubscriptions += 1;
  }

  public invalidate(): void {
    this.invalidations.push("invalidate");
  }

  public sendInputEvent(event: IsolatedKeyboardInputEvent): void {
    this.inputEvents.push(event);
  }

  public async insertText(_text: string): Promise<void> {}

  public on(event: "console-message", listener: ConsoleMessageListener): void;
  public on(event: "did-start-navigation", listener: DidStartNavigationListener): void;
  public on(event: "did-navigate", listener: () => void): void;
  public on(event: "render-process-gone", listener: () => void): void;
  public on(event: string, listener: (...args: never[]) => void): void {
    this.events.on(event, listener);
  }

  public emitStartNavigation(
    url: string,
    options?: { isSameDocument?: boolean; isMainFrame?: boolean },
  ): void {
    const isSameDocument = options?.isSameDocument ?? false;
    const isMainFrame = options?.isMainFrame ?? true;
    if (isMainFrame) {
      this.url = url;
    }
    this.events.emit("did-start-navigation", {}, url, isSameDocument, isMainFrame);
  }

  public emitDidNavigate(url: string): void {
    this.url = url;
    this.events.emit("did-navigate");
  }

  public once(event: "destroyed", listener: () => void): void {
    expect(event).toBe("destroyed");
    this.destroyedListeners.add(listener);
  }

  public removeListener(event: "destroyed", listener: () => void): void {
    expect(event).toBe("destroyed");
    this.destroyedListeners.delete(listener);
  }

  public emitConsoleMessage(input: {
    level: unknown;
    message: unknown;
    line: unknown;
    sourceId: unknown;
  }): void {
    if (this.events.listenerCount("console-message") === 0) {
      throw new Error("Console listener was not registered");
    }
    this.events.emit("console-message", {}, input.level, input.message, input.line, input.sourceId);
  }

  public destroy(): void {
    this.destroyed = true;
    this.debugger.emitDetach();
    this.frameListener = null;
    this.events.removeAllListeners();
    for (const listener of this.destroyedListeners) {
      this.destroyedListeners.delete(listener);
      listener();
    }
  }
}

describe("browser automation IPC adapter", () => {
  const createdGuests: FakeWebContents[] = [];
  const createGuest = (id: number): FakeWebContents => {
    const guest = new FakeWebContents(id);
    createdGuests.push(guest);
    return guest;
  };

  afterEach(() => {
    while (createdGuests.length > 0) {
      const guest = createdGuests.pop();
      if (guest && !guest.isDestroyed()) {
        guest.destroy();
      }
    }
  });
  test("isolates snapshot refs by host window and releases them on destruction", () => {
    const registry = new HostSnapshotEngineRegistry();
    const firstHost = new FakeHostWebContents(1);
    const secondHost = new FakeHostWebContents(2);

    const firstEngine = registry.get(firstHost);
    expect(registry.get(firstHost)).toBe(firstEngine);
    expect(registry.get(secondHost)).not.toBe(firstEngine);

    firstHost.destroy();
    expect(registry.get(new FakeHostWebContents(1))).not.toBe(firstEngine);
  });

  test("sends contained keyboard input directly to the guest", () => {
    const contents = new FakeWebContents(19);
    const tab = adaptWebContents(contents);

    tab.sendInputEvent({ type: "keyDown", keyCode: "Enter", skipIfUnhandled: true });

    expect(contents.inputEvents).toEqual([
      { type: "keyDown", keyCode: "Enter", skipIfUnhandled: true },
    ]);
  });

  test("runs scripts across every frame in the subtree and skips disposed frames", async () => {
    const contents = new FakeWebContents(2101);
    const calls: string[] = [];
    const frame = (name: string, result: unknown, fail = false) => ({
      executeJavaScript: async (): Promise<unknown> => {
        calls.push(name);
        if (fail) throw new Error("Render frame was disposed");
        return result;
      },
    });
    contents.mainFrame = {
      framesInSubtree: [frame("main", false), frame("child", true), frame("disposed", false, true)],
    };
    const tab = adaptWebContents(contents);

    await expect(tab.executeJavaScriptInAllFrames?.("probe")).resolves.toEqual([
      false,
      true,
      false,
    ]);
    expect(calls).toEqual(["main", "child", "disposed"]);
  });

  test("falls back to the main frame when no frame tree is exposed", async () => {
    const contents = new FakeWebContents(2102);
    const tab = adaptWebContents(contents);

    await expect(tab.executeJavaScriptInAllFrames?.("probe")).resolves.toEqual([true]);
  });

  test("captures one rendered frame and releases the subscription", async () => {
    const contents = new FakeWebContents(20);
    const tab = adaptWebContents(contents);
    const controller = new AbortController();
    const capture = tab.captureFrame(controller.signal);
    contents.frameListener?.(new FakeImage());

    expect((await capture).getSize()).toEqual({ width: 640, height: 480 });
    expect(contents.frameListener).toBeNull();
    controller.abort();
    expect(contents.endedFrameSubscriptions).toBe(1);
  });

  test("resolves the first rendered frame without inspecting its pixels", async () => {
    const contents = new FakeWebContents(2004);
    const tab = adaptWebContents(contents);
    const controller = new AbortController();
    const capture = tab.captureFrame(controller.signal);
    const first = new FakeImage();
    const later = new FakeImage();

    contents.frameListener?.(first);
    expect(await capture).toBe(first);
    contents.frameListener?.(later);

    expect(contents.frameListener).toBeNull();
    controller.abort();
    expect(contents.endedFrameSubscriptions).toBe(1);
  });

  test("cancels a pending frame subscription when the capture budget expires", async () => {
    const contents = new FakeWebContents(2001);
    const tab = adaptWebContents(contents);
    const controller = new AbortController();
    const capture = tab.captureFrame(controller.signal);
    const failure = expect(capture).rejects.toThrow("capture deadline");
    controller.abort(new Error("capture deadline"));

    await failure;
    expect(contents.frameListener).toBeNull();
    expect(contents.endedFrameSubscriptions).toBe(1);
  });

  test("closing a guest settles its screenshot and releases the next queued capture", async () => {
    vi.useFakeTimers();
    try {
      const closing = new FakeWebContents(2002);
      const next = new FakeWebContents(2003);
      const tabs = new Map([
        ["closing", adaptWebContents(closing)],
        ["next", adaptWebContents(next)],
      ]);
      const registry: BrowserRegistry = {
        listRegisteredBrowserIdsForWorkspace: () => [...tabs.keys()],
        getTabContents: (id) => tabs.get(id) ?? null,
        getBrowserScope: () => ({ serverId: "server-a", workspaceId: "workspace-a" }),
        getWorkspaceActiveBrowserId: () => null,
      };
      const capture = (browserId: string) =>
        executeAutomationCommand(
          {
            type: "browser.automation.execute.request",
            requestId: browserId,
            workspaceId: "workspace-a",
            command: { command: "screenshot", args: { browserId, fullPage: false } },
          },
          registry,
          { serverId: "server-a", uploadRoot: null },
        );
      let closedResult: unknown;
      const closedCapture = Promise.resolve(capture("closing")).then((result) => {
        closedResult = result;
        return result;
      });
      const nextCapture = capture("next");
      await vi.advanceTimersByTimeAsync(0);
      expect(closing.frameListener).not.toBeNull();
      closing.destroy();
      await vi.advanceTimersByTimeAsync(0);
      expect(closedResult).toEqual({
        requestId: "closing",
        ok: false,
        error: {
          code: "browser_tab_closed",
          message: "Browser tab closing has been closed",
          retryable: false,
        },
      });
      expect(closing.destroyedListeners.size).toBe(0);
      expect(next.frameListener).not.toBeNull();
      next.frameListener?.(new FakeImage());
      await expect(nextCapture).resolves.toMatchObject({ ok: true });
      await closedCapture;
      expect(next.destroyedListeners.size).toBe(1);
    } finally {
      await vi.runAllTimersAsync();
      vi.useRealTimers();
    }
  });

  test("collects console messages until the guest is destroyed", () => {
    const contents = new FakeWebContents(21);
    const tab = adaptWebContents(contents);

    contents.emitConsoleMessage({
      level: "warning",
      message: "hello",
      line: 12,
      sourceId: "https://example.com/app.js",
    });

    expect(tab.getConsoleMessages?.()).toEqual([
      {
        level: "warning",
        message: "hello",
        line: 12,
        source: "https://example.com/app.js",
        timestamp: expect.any(Number),
      },
    ]);

    expect(() => contents.destroy()).not.toThrow();

    expect(tab.getConsoleMessages?.()).toEqual([]);
  });

  test("attaches the debugger before sending a CDP command", async () => {
    const contents = new FakeWebContents(2102);
    const tab = adaptWebContents(contents);

    const result = await tab.sendDebugCommand?.("Page.captureScreenshot", {
      format: "png",
    });

    expect(result).toEqual({ ok: true });
    expect(contents.debugger.attachedProtocolVersions).toEqual(["1.3"]);
    expect(contents.debugger.commands).toEqual([
      { command: "Page.captureScreenshot", params: { format: "png" } },
    ]);
  });

  test("reads a document that refuses injected scripts through DevTools", async () => {
    const contents = createGuest(33);
    contents.executeJavaScript = async () => {
      throw new Error("Script failed to execute");
    };
    const tab = adaptWebContents(contents);

    await expect(tab.executeJavaScript("document.body.innerText")).resolves.toBe(true);
    expect(contents.debugger.commands).toEqual([
      {
        command: "Runtime.evaluate",
        params: { expression: "document.body.innerText", awaitPromise: true, returnByValue: true },
      },
    ]);
  });

  test("does not run a script again that failed in a document with scripts", async () => {
    const contents = createGuest(34);
    contents.executeJavaScript = async (code) => {
      if (code === "submit()") {
        throw new Error("Script failed to execute");
      }
      return 0;
    };
    const tab = adaptWebContents(contents);

    await expect(tab.executeJavaScript("submit()")).rejects.toThrow("Script failed to execute");
    expect(contents.debugger.commands).toEqual([]);
  });

  test("preserves exact return values and propagates DevTools exceptions on sandboxed documents", async () => {
    const contents = createGuest(35);
    contents.executeJavaScript = async () => {
      throw new Error("Script failed to execute");
    };
    const tab = adaptWebContents(contents);

    contents.debugger.runtimeEvaluateResult = () => ({ result: { type: "number", value: 0 } });
    await expect(tab.executeJavaScript("0")).resolves.toBe(0);

    contents.debugger.runtimeEvaluateResult = () => ({ result: { type: "undefined" } });
    await expect(tab.executeJavaScript("void 0")).resolves.toBeUndefined();

    contents.debugger.runtimeEvaluateResult = () => ({
      exceptionDetails: {
        text: "Uncaught",
        exception: {
          type: "object",
          subtype: "error",
          description: "ReferenceError: x is not defined",
        },
      },
    });
    await expect(tab.executeJavaScript("x")).rejects.toThrow("ReferenceError: x is not defined");

    contents.debugger.runtimeEvaluateResult = () => ({
      exceptionDetails: {
        text: "Uncaught",
        exception: { type: "string", value: "plain thrown string" },
      },
    });
    await expect(tab.executeJavaScript('throw "plain thrown string"')).rejects.toThrow(
      "plain thrown string",
    );
  });

  test("does not fall back to DevTools if the guest is destroyed before or during the script probe", async () => {
    const contents = createGuest(36);
    contents.executeJavaScript = async (code) => {
      if (code === "0") {
        contents.destroy();
      }
      throw new Error("Script failed to execute");
    };
    const tab = adaptWebContents(contents);

    await expect(tab.executeJavaScript("document.body.innerText")).rejects.toThrow(
      "Script failed to execute",
    );
    expect(contents.debugger.commands).toEqual([]);
  });

  test("does not re-run a failed script through DevTools after the page navigates or reloads", async () => {
    const contents = createGuest(37);
    contents.url = "https://app.example.com/form";
    contents.executeJavaScript = async (code) => {
      if (code === "submit()") {
        contents.emitStartNavigation("https://raw.githubusercontent.com/example/file.txt");
      }
      throw new Error("Script failed to execute");
    };
    const tab = adaptWebContents(contents);

    await expect(tab.executeJavaScript("submit()")).rejects.toThrow("Script failed to execute");
    expect(contents.debugger.commands).toEqual([]);

    contents.executeJavaScript = async (code) => {
      if (code === "0") {
        contents.emitDidNavigate(contents.url);
      }
      throw new Error("Script failed to execute");
    };
    await expect(tab.executeJavaScript("reloadCheck()")).rejects.toThrow(
      "Script failed to execute",
    );
    expect(contents.debugger.commands).toEqual([]);
  });

  test("does not dispatch a queued fallback script onto a replacement document", async () => {
    const contents = createGuest(39);
    contents.url = "https://raw.githubusercontent.com/example/old.txt";
    const probeRan = deferred<void>();
    contents.executeJavaScript = async (code) => {
      if (code === "0") {
        probeRan.resolve();
      }
      throw new Error("Script failed to execute");
    };
    contents.debugger.blockedCommandNames.add("Page.captureScreenshot");
    const screenshotStarted = deferred<void>();
    contents.debugger.beforeCommand = (command) => {
      if (command === "Page.captureScreenshot") {
        screenshotStarted.resolve();
      }
      if (command === "Page.getLayoutMetrics") {
        // Trigger a same-URL reload from a queued command ahead of the fallback after the
        // fallback has already passed the probe and entered the CDP queue.
        contents.emitStartNavigation(contents.url);
      }
    };
    const tab = adaptWebContents(contents);

    const screenshot = tab.sendDebugCommand?.("Page.captureScreenshot", { format: "png" });
    await screenshotStarted.promise;
    const layoutMetrics = tab.sendDebugCommand?.("Page.getLayoutMetrics");

    const queuedScript = tab.executeJavaScript("readOldDocument()");
    await probeRan.promise;

    contents.debugger.blockedCommandNames.clear();
    contents.debugger.finishNextCommand();

    await expect(screenshot).resolves.toEqual({ ok: true });
    await expect(layoutMetrics).resolves.toEqual({ ok: true });
    await expect(queuedScript).rejects.toThrow("Script failed to execute");
    expect(contents.debugger.commands).toEqual([
      { command: "Page.captureScreenshot", params: { format: "png" } },
      { command: "Page.getLayoutMetrics", params: {} },
    ]);
  });

  test("does not stall later tools while a sandboxed evaluation promise is still pending", async () => {
    const contents = createGuest(38);
    contents.executeJavaScript = async () => {
      throw new Error("Script failed to execute");
    };
    const pendingEvalDispatched = deferred<void>();
    const pendingEvalSettled = deferred<unknown>();
    contents.debugger.runtimeEvaluateResult = (expression) => {
      if (expression === "waitForClick()") {
        pendingEvalDispatched.resolve();
        return pendingEvalSettled.promise;
      }
      if (expression === "snapshot()") {
        return { result: { type: "string", value: "snapshot-ok" } };
      }
      if (expression === "afterDetach()") {
        return { result: { type: "string", value: "eval:afterDetach()" } };
      }
      return undefined;
    };
    const tab = adaptWebContents(contents);

    const pendingEval = tab.executeJavaScript("waitForClick()");
    await pendingEvalDispatched.promise;

    contents.debugger.promptDialogs.push({
      type: "prompt",
      message: "Confirm?",
      defaultValue: "",
      action: "dismissed",
      timestamp: 1,
    });
    const snapshotCapture = await tab.captureDialogs?.(() => tab.executeJavaScript("snapshot()"));

    expect(snapshotCapture).toEqual({
      result: "snapshot-ok",
      dialogs: [
        {
          type: "prompt",
          message: "Confirm?",
          defaultValue: "",
          action: "dismissed",
          timestamp: 1,
        },
      ],
    });
    expect(contents.debugger.attachedProtocolVersions).toEqual(["1.3"]);

    pendingEvalSettled.resolve({ result: { type: "string", value: "clicked" } });
    await expect(pendingEval).resolves.toBe("clicked");

    contents.debugger.emitDetach();
    await expect(tab.executeJavaScript("afterDetach()")).resolves.toBe("eval:afterDetach()");
    expect(contents.debugger.attachedProtocolVersions).toEqual(["1.3"]);
  });

  test("serializes CDP commands per guest contents", async () => {
    const contents = new FakeWebContents(23);
    contents.debugger.blockCommands = true;
    const tab = adaptWebContents(contents);

    const first = tab.sendDebugCommand?.("Input.dispatchMouseEvent", { type: "mouseMoved" });
    const second = tab.sendDebugCommand?.("Page.captureScreenshot", { format: "png" });
    await flushMicrotasks();

    expect(contents.debugger.commands).toEqual([
      { command: "Input.dispatchMouseEvent", params: { type: "mouseMoved" } },
    ]);

    contents.debugger.finishNextCommand();
    await flushMicrotasks();

    expect(contents.debugger.commands).toEqual([
      { command: "Input.dispatchMouseEvent", params: { type: "mouseMoved" } },
      { command: "Page.captureScreenshot", params: { format: "png" } },
    ]);

    contents.debugger.finishNextCommand();
    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
  });

  test("handles JavaScript dialogs through the per-tab CDP queue", async () => {
    const contents = new FakeWebContents(24);
    const tab = adaptWebContents(contents);

    const captured = tab.captureDialogs?.(async () => {
      contents.debugger.blockCommands = true;
      const input = tab.sendDebugCommand?.("Input.dispatchMouseEvent", { type: "mouseReleased" });
      await flushMicrotasks();

      contents.debugger.emitMessage("Page.javascriptDialogOpening", {
        type: "confirm",
        message: "Delete item?",
      });
      await flushMicrotasks();

      expect(contents.debugger.commands).toEqual([
        { command: "Page.enable", params: {} },
        {
          command: "Runtime.evaluate",
          params: { expression: expect.any(String), returnByValue: true },
        },
        { command: "Input.dispatchMouseEvent", params: { type: "mouseReleased" } },
        { command: "Page.handleJavaScriptDialog", params: { accept: false } },
      ]);

      contents.debugger.blockCommands = false;
      contents.debugger.finishNextCommand();
      await input;
      await flushMicrotasks();
      return "done";
    });

    await expect(captured).resolves.toEqual({
      result: "done",
      dialogs: [
        {
          type: "confirm",
          message: "Delete item?",
          action: "dismissed",
          timestamp: expect.any(Number),
        },
      ],
    });
    expect(contents.debugger.commands).toEqual([
      { command: "Page.enable", params: {} },
      {
        command: "Runtime.evaluate",
        params: { expression: expect.any(String), returnByValue: true },
      },
      { command: "Input.dispatchMouseEvent", params: { type: "mouseReleased" } },
      { command: "Page.handleJavaScriptDialog", params: { accept: false } },
      {
        command: "Runtime.evaluate",
        params: { expression: expect.any(String), returnByValue: true },
      },
      {
        command: "Runtime.evaluate",
        params: { expression: expect.any(String), returnByValue: true },
      },
    ]);
  });

  test("handles JavaScript dialogs while the triggering CDP input command is still in flight", async () => {
    const contents = new FakeWebContents(25);
    const tab = adaptWebContents(contents);

    const captured = tab.captureDialogs?.(async () => {
      contents.debugger.blockedCommandNames.add("Input.dispatchMouseEvent");
      const input = tab.sendDebugCommand?.("Input.dispatchMouseEvent", { type: "mousePressed" });
      await flushMicrotasks();

      contents.debugger.emitMessage("Page.javascriptDialogOpening", {
        type: "alert",
        message: "Saved",
      });
      await flushMicrotasks();

      expect(contents.debugger.commands).toEqual([
        { command: "Page.enable", params: {} },
        {
          command: "Runtime.evaluate",
          params: { expression: expect.any(String), returnByValue: true },
        },
        { command: "Input.dispatchMouseEvent", params: { type: "mousePressed" } },
        { command: "Page.handleJavaScriptDialog", params: { accept: true } },
      ]);

      contents.debugger.blockedCommandNames.clear();
      contents.debugger.finishNextCommand();
      await input;
      return "done";
    });

    await expect(captured).resolves.toEqual({
      result: "done",
      dialogs: [
        {
          type: "alert",
          message: "Saved",
          action: "accepted",
          timestamp: expect.any(Number),
        },
      ],
    });
    expect(contents.debugger.commands.at(-1)).toEqual({
      command: "Runtime.evaluate",
      params: {
        expression: expect.stringContaining("delete window[stateKey]"),
        returnByValue: true,
      },
    });
  });

  test("keeps the prompt shim installed until overlapping captures finish", async () => {
    const contents = new FakeWebContents(26);
    const tab = adaptWebContents(contents);
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    const finishFirst = deferred<void>();
    const finishSecond = deferred<void>();

    const first = tab.captureDialogs?.(async () => {
      firstStarted.resolve();
      await finishFirst.promise;
      return "first";
    });
    await firstStarted.promise;

    const second = tab.captureDialogs?.(async () => {
      secondStarted.resolve();
      await finishSecond.promise;
      return "second";
    });
    await secondStarted.promise;

    contents.debugger.promptDialogs.push(
      {
        type: "prompt",
        message: "First?",
        defaultValue: "one",
        action: "dismissed",
        timestamp: 1,
      },
      {
        type: "prompt",
        message: "Second?",
        defaultValue: "two",
        action: "dismissed",
        timestamp: 2,
      },
    );

    finishFirst.resolve();
    await expect(first).resolves.toEqual({
      result: "first",
      dialogs: [
        {
          type: "prompt",
          message: "First?",
          defaultValue: "one",
          action: "dismissed",
          timestamp: 1,
        },
        {
          type: "prompt",
          message: "Second?",
          defaultValue: "two",
          action: "dismissed",
          timestamp: 2,
        },
      ],
    });
    expect(
      contents.debugger.commands.some(
        (entry) =>
          entry.command === "Runtime.evaluate" &&
          typeof entry.params.expression === "string" &&
          entry.params.expression.includes("delete window[stateKey]"),
      ),
    ).toBe(false);

    finishSecond.resolve();
    await expect(second).resolves.toEqual({
      result: "second",
      dialogs: [
        {
          type: "prompt",
          message: "First?",
          defaultValue: "one",
          action: "dismissed",
          timestamp: 1,
        },
        {
          type: "prompt",
          message: "Second?",
          defaultValue: "two",
          action: "dismissed",
          timestamp: 2,
        },
      ],
    });
    expect(contents.debugger.commands.at(-1)).toEqual({
      command: "Runtime.evaluate",
      params: {
        expression: expect.stringContaining("delete window[stateKey]"),
        returnByValue: true,
      },
    });
  });

  test("leaves JavaScript dialogs alone when no capture is active", async () => {
    const contents = new FakeWebContents(28);
    const tab = adaptWebContents(contents);

    await expect(tab.captureDialogs?.(async () => "done")).resolves.toEqual({
      result: "done",
      dialogs: [],
    });
    contents.debugger.emitMessage("Page.javascriptDialogOpening", {
      type: "confirm",
      message: "Unsaved changes?",
    });
    await flushMicrotasks();

    expect(contents.debugger.commands).not.toContainEqual({
      command: "Page.handleJavaScriptDialog",
      params: { accept: false },
    });
  });

  test("treats prompt shim drain failures after navigation as no dialogs", async () => {
    const contents = new FakeWebContents(29);
    contents.debugger.failPromptDrain = true;
    const tab = adaptWebContents(contents);

    await expect(tab.captureDialogs?.(async () => "navigated")).resolves.toEqual({
      result: "navigated",
      dialogs: [],
    });

    expect(contents.debugger.commands).toEqual([
      { command: "Page.enable", params: {} },
      {
        command: "Runtime.evaluate",
        params: { expression: expect.any(String), returnByValue: true },
      },
      {
        command: "Runtime.evaluate",
        params: { expression: expect.any(String), returnByValue: true },
      },
      {
        command: "Runtime.evaluate",
        params: {
          expression: expect.stringContaining("delete window[stateKey]"),
          returnByValue: true,
        },
      },
    ]);
  });

  test("runs the command without dialog capture when CDP setup fails", async () => {
    const contents = new FakeWebContents(30);
    contents.debugger.failedCommandNames.add("Page.enable");
    const tab = adaptWebContents(contents);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(tab.captureDialogs?.(async () => "done")).resolves.toEqual({
      result: "done",
      dialogs: [],
    });

    expect(warn).toHaveBeenCalledWith(
      "[browser-automation] Dialog capture unavailable; running command without it",
      { contentsId: 30, error: expect.any(Error) },
    );
    warn.mockRestore();
  });

  test("does not run the command after the debugger target closes during setup", async () => {
    const contents = new FakeWebContents(31);
    contents.debugger.beforeCommand = (command) => {
      if (command === "Page.enable") {
        contents.destroy();
      }
    };
    contents.debugger.failedCommandErrors.set(
      "Page.enable",
      new Error("target closed while handling command"),
    );
    const tab = adaptWebContents(contents);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      tab.captureDialogs?.(() => tab.loadURL("https://replacement.example.com")),
    ).rejects.toThrow("target closed while handling command");
    expect(contents.loadedUrls).toEqual([]);
    expect(warn).not.toHaveBeenCalled();

    warn.mockRestore();
  });

  test("runs without dialog capture after a live debugger session detaches", async () => {
    const contents = new FakeWebContents(32);
    const tab = adaptWebContents(contents);

    await expect(tab.captureDialogs?.(async () => "captured")).resolves.toEqual({
      result: "captured",
      dialogs: [],
    });
    contents.debugger.emitDetach();
    contents.debugger.failedCommandNames.add("Page.enable");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      tab.captureDialogs?.(() => tab.loadURL("https://replacement.example.com")),
    ).resolves.toEqual({ result: undefined, dialogs: [] });
    expect(contents.loadedUrls).toEqual(["https://replacement.example.com"]);
    expect(contents.debugger.attachedProtocolVersions).toEqual(["1.3"]);
    expect(warn).toHaveBeenCalledWith(
      "[browser-automation] Dialog capture unavailable; running command without it",
      { contentsId: 32, error: expect.any(Error) },
    );

    warn.mockRestore();
  });
});

class FakeHostWebContents {
  private destroyedListener: (() => void) | null = null;

  public constructor(public readonly id: number) {}

  public once(event: "destroyed", listener: () => void): void {
    expect(event).toBe("destroyed");
    this.destroyedListener = listener;
  }

  public destroy(): void {
    this.destroyedListener?.();
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("pixel capture frame production", () => {
  test.each([true, false])(
    "restores the prior throttling policy (%s) after capture or failure",
    async (previous) => {
      const contents = new FakeWebContents(8001);
      contents.backgroundThrottling = previous;
      const tab = adaptWebContents(contents);
      expect(
        await tab.withFrameProduction(async () => {
          expect(contents.backgroundThrottling).toBe(false);
          return "pixels";
        }),
      ).toBe("pixels");
      expect(contents.backgroundThrottling).toBe(previous);
      await expect(
        tab.withFrameProduction(async () => {
          throw new Error("capture failed");
        }),
      ).rejects.toThrow("capture failed");
      expect(contents.backgroundThrottling).toBe(previous);
    },
  );

  test("does not touch a guest destroyed during capture", async () => {
    const contents = new FakeWebContents(8002);
    const tab = adaptWebContents(contents);
    await expect(
      tab.withFrameProduction(async () => {
        contents.destroyed = true;
        throw new Error("capture closed");
      }),
    ).rejects.toThrow("capture closed");
  });
});
