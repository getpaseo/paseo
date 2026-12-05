import { describe, expect, test, vi } from "vitest";
import { executeAutomationCommand, type BrowserRegistry, type TabImage } from "./service.js";
import {
  adaptWebContents,
  HostSnapshotEngineRegistry,
  registerBrowserAutomationIpc,
} from "./ipc.js";
import { FrameGoneError, type FrameDebugSession, type FrameExecutionContext } from "./frames.js";
import type { IsolatedKeyboardInputEvent } from "./trusted-input.js";

class FakeImage implements TabImage {
  public constructor(private readonly alpha = 255) {}

  public toPNG(): Uint8Array {
    return new Uint8Array([137, 80, 78, 71]);
  }

  public getSize(): { width: number; height: number } {
    return { width: 640, height: 480 };
  }

  public toBitmap(): Uint8Array {
    return new Uint8Array([0, 0, 0, 0, 10, 20, 30, this.alpha]);
  }
}

type FakeDebuggerMessageListener = (
  event: unknown,
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
) => void;

interface FakeDebuggerEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

class FakeDebugger {
  public attachedProtocolVersions: string[] = [];
  public commands: Array<{
    command: string;
    params: Record<string, unknown>;
    sessionId?: string;
  }> = [];
  // Events Chromium reports while it handles a command, before the command answers.
  public eventsDuringCommand:
    | ((command: string, sessionId: string | undefined) => FakeDebuggerEvent[])
    | null = null;
  public blockCommands = false;
  public readonly blockedCommandNames = new Set<string>();
  public readonly failedCommandNames = new Set<string>();
  public readonly failedCommandErrors = new Map<string, Error>();
  public readonly promptDialogs: unknown[] = [];
  public failPromptDrain = false;
  public beforeCommand: ((command: string) => void) | null = null;
  public failWhen: ((command: string, sessionId: string | undefined) => Error | null) | null = null;
  public readonly messageListeners = new Set<FakeDebuggerMessageListener>();
  private detachListener: (() => void) | null = null;
  private readonly blockedCommands: Array<() => void> = [];

  public isAttached(): boolean {
    return this.attachedProtocolVersions.length > 0;
  }

  public attach(protocolVersion?: string): void {
    this.attachedProtocolVersions.push(protocolVersion ?? "");
  }

  public async sendCommand(
    command: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> {
    this.commands.push({ command, params: params ?? {}, ...(sessionId ? { sessionId } : {}) });
    this.beforeCommand?.(command);
    for (const event of this.eventsDuringCommand?.(command, sessionId) ?? []) {
      this.emitMessage(event.method, event.params, event.sessionId);
    }
    const commandError =
      this.failWhen?.(command, sessionId) ?? this.failedCommandErrors.get(command);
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
      return { result: { value: true } };
    }
    return { ok: true };
  }

  public on(
    event: "message" | "detach",
    listener: FakeDebuggerMessageListener | (() => void),
  ): void {
    if (event === "detach") {
      this.detachListener = listener as () => void;
      return;
    }
    this.messageListeners.add(listener);
  }

  public removeListener(event: "message", listener: FakeDebuggerMessageListener): void {
    expect(event).toBe("message");
    this.messageListeners.delete(listener);
  }

  public emitMessage(method: string, params?: Record<string, unknown>, sessionId?: string): void {
    if (this.messageListeners.size === 0) {
      throw new Error("Debugger message listener was not registered");
    }
    for (const listener of this.messageListeners) {
      listener({}, method, params, sessionId);
    }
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

class FakeWebFrame {
  public readonly scripts: string[] = [];
  public readonly frames: FakeWebFrame[] = [];
  public detached = false;
  public destroyed = false;
  public failure: Error | null = null;
  // Scripts never settle, as Electron leaves them when the frame is destroyed mid-script.
  public hangs = false;

  public constructor(
    public readonly frameTreeNodeId: number,
    public readonly parent: FakeWebFrame | null = null,
    public readonly processId = parent?.processId ?? 1,
  ) {
    parent?.frames.push(this);
  }

  public get framesInSubtree(): FakeWebFrame[] {
    return [this, ...this.frames.flatMap((frame) => frame.framesInSubtree)];
  }

  public isDestroyed(): boolean {
    return this.destroyed;
  }

  public async executeJavaScript(code: string): Promise<unknown> {
    this.scripts.push(code);
    if (this.hangs) {
      return new Promise(() => {});
    }
    if (this.failure) {
      throw this.failure;
    }
    return `ran in frame ${this.frameTreeNodeId}`;
  }
}

class FakeWebContents {
  public readonly mainFrame = new FakeWebFrame(1);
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
  private consoleMessageListener: ConsoleMessageListener | null = null;
  public readonly destroyedListeners = new Set<() => void>();
  public destroyed = false;

  public constructor(private readonly webContentsId: number) {}

  public get id(): number {
    if (this.destroyed) {
      throw new TypeError("Object has been destroyed");
    }
    return this.webContentsId;
  }

  public getURL(): string {
    return "https://example.com";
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

  public async executeJavaScript(): Promise<unknown> {
    return null;
  }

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

  public on(event: "console-message", listener: ConsoleMessageListener): void {
    expect(event).toBe("console-message");
    this.consoleMessageListener = listener;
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
    if (!this.consoleMessageListener) {
      throw new Error("Console listener was not registered");
    }
    this.consoleMessageListener({}, input.level, input.message, input.line, input.sourceId);
  }

  public destroy(): void {
    this.destroyed = true;
    this.debugger.emitDetach();
    this.frameListener = null;
    for (const listener of this.destroyedListeners) {
      this.destroyedListeners.delete(listener);
      listener();
    }
  }
}

describe("browser automation IPC adapter", () => {
  test("lists every live frame below the main frame with its parent and scripts it in place", async () => {
    const contents = new FakeWebContents(9001);
    const payment = new FakeWebFrame(2, contents.mainFrame, 2);
    const verify = new FakeWebFrame(3, payment);
    const sameSite = new FakeWebFrame(6, contents.mainFrame);
    const closed = new FakeWebFrame(4, contents.mainFrame);
    closed.destroyed = true;
    const removed = new FakeWebFrame(5, contents.mainFrame);
    removed.detached = true;
    const tab = adaptWebContents(contents);

    const frames = tab.getChildFrames();

    expect(
      frames.map(({ id, parentId, isOutOfProcess }) => ({ id, parentId, isOutOfProcess })),
    ).toEqual([
      { id: 2, parentId: null, isOutOfProcess: true },
      { id: 3, parentId: 2, isOutOfProcess: false },
      { id: 6, parentId: null, isOutOfProcess: false },
    ]);
    await expect(frames[1].executeJavaScript("document.title")).resolves.toBe("ran in frame 3");
    expect(verify.scripts).toEqual(["document.title"]);
    expect(payment.scripts).toEqual([]);
    expect(sameSite.scripts).toEqual([]);
    expect(contents.mainFrame.scripts).toEqual([]);
  });

  test("keeps out-of-process iframe sessions attached across commands and lists their main worlds", async () => {
    const contents = new FakeWebContents(9002);
    contents.debugger.eventsDuringCommand = oopifTargetEvents;
    const tab = adaptWebContents(contents);

    const contexts = await tab.withFrameDebugSessions?.(async (opened) => {
      await opened[2].send("DOM.describeNode", { objectId: "node" });
      return contextsOf(opened);
    });
    await tab.withFrameDebugSessions?.(async () => undefined);

    expect(contexts).toEqual([
      [{ id: 1, frameId: "MAIN" }],
      [{ id: 3, frameId: "PAYMENT" }],
      [
        { id: 5, frameId: "VERIFY" },
        { id: 6, frameId: "VERIFY-2" },
      ],
    ]);
    const enableAndDisable = [
      { command: "Runtime.enable", params: {} },
      { command: "Runtime.enable", params: {}, sessionId: "payment" },
      { command: "Runtime.enable", params: {}, sessionId: "verify" },
    ];
    const disable = enableAndDisable.map((entry) => ({ ...entry, command: "Runtime.disable" }));
    expect(contents.debugger.commands).toEqual([
      { command: "Target.setAutoAttach", params: IFRAME_AUTO_ATTACH },
      { command: "Target.setAutoAttach", params: IFRAME_AUTO_ATTACH, sessionId: "payment" },
      { command: "Target.setAutoAttach", params: IFRAME_AUTO_ATTACH, sessionId: "verify" },
      ...enableAndDisable,
      { command: "DOM.describeNode", params: { objectId: "node" }, sessionId: "verify" },
      ...disable,
      ...enableAndDisable,
      ...disable,
    ]);
    // Auto-attach stays on, so no session is ever detached and no filtered disable is sent.
    expect(contents.debugger.commands.map((entry) => entry.command)).not.toContain(
      "Target.detachFromTarget",
    );
    expect(contents.debugger.messageListeners.size).toBe(1);
  });

  test("uses the session a frame attaches with after it navigates, and drops the one it left", async () => {
    const contents = new FakeWebContents(9003);
    contents.debugger.eventsDuringCommand = oopifTargetEvents;
    const tab = adaptWebContents(contents);
    await tab.withFrameDebugSessions?.(async () => undefined);

    // A cross-site navigation swaps the frame's process: its session and its child's detach, and
    // the new document attaches under a new session while no command is running.
    contents.debugger.emitMessage("Target.detachedFromTarget", { sessionId: "payment" }, "");
    contents.debugger.emitMessage(
      "Target.attachedToTarget",
      { sessionId: "payment-2", targetInfo: { type: "iframe" } },
      "",
    );
    const contexts = await tab.withFrameDebugSessions?.(async (opened) => {
      await opened[1].send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 2 });
      return contextsOf(opened);
    });

    expect(contexts).toEqual([[{ id: 1, frameId: "MAIN" }], [{ id: 7, frameId: "PAYMENT-2" }]]);
    expect(contents.debugger.commands.at(-3)).toEqual({
      command: "Input.dispatchMouseEvent",
      params: { type: "mouseMoved", x: 1, y: 2 },
      sessionId: "payment-2",
    });
  });

  test("skips a frame session that detaches while its frames are being listed", async () => {
    const contents = new FakeWebContents(9004);
    contents.debugger.eventsDuringCommand = (command, sessionId) =>
      command === "Runtime.enable" && sessionId === "verify"
        ? [
            {
              method: "Target.detachedFromTarget",
              params: { sessionId: "verify" },
              sessionId: "payment",
            },
          ]
        : oopifTargetEvents(command, sessionId);
    contents.debugger.failWhen = (command, sessionId) =>
      command === "Runtime.enable" && sessionId === "verify"
        ? new Error("No session with given id")
        : null;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const tab = adaptWebContents(contents);

    try {
      const contexts = await tab.withFrameDebugSessions?.(async (opened) => contextsOf(opened));

      expect(contexts).toEqual([[{ id: 1, frameId: "MAIN" }], [{ id: 3, frameId: "PAYMENT" }]]);
      expect(warn).not.toHaveBeenCalled();
      expect(
        contents.debugger.commands.filter((entry) => entry.command === "Runtime.disable"),
      ).toEqual([
        { command: "Runtime.disable", params: {} },
        { command: "Runtime.disable", params: {}, sessionId: "payment" },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  test("reports a frame session that fails while still attached", async () => {
    const contents = new FakeWebContents(9005);
    contents.debugger.eventsDuringCommand = oopifTargetEvents;
    contents.debugger.failWhen = (command, sessionId) =>
      command === "Runtime.enable" && sessionId === "verify" ? new Error("Internal error") : null;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const tab = adaptWebContents(contents);

    try {
      const count = await tab.withFrameDebugSessions?.(async (opened) => opened.length);

      expect(count).toBe(2);
      expect(warn).toHaveBeenCalledWith(
        "[browser-automation] Runtime.enable failed for a frame session",
        expect.objectContaining({ message: "Internal error" }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  test("emulates focus in every out-of-process frame, including ones that attach later", async () => {
    const contents = new FakeWebContents(9006);
    contents.debugger.eventsDuringCommand = oopifTargetEvents;
    const tab = adaptWebContents(contents);

    await tab.enableFocusEmulation?.();
    contents.debugger.emitMessage(
      "Target.attachedToTarget",
      { sessionId: "late", targetInfo: { type: "iframe" } },
      "",
    );
    await tab.withFrameDebugSessions?.(async () => undefined);

    const emulated = contents.debugger.commands
      .filter((entry) => entry.command === "Emulation.setFocusEmulationEnabled")
      .map((entry) => [entry.sessionId ?? "page", entry.params]);
    expect(emulated).toEqual([
      ["page", { enabled: true }],
      ["payment", { enabled: true }],
      ["verify", { enabled: true }],
      ["late", { enabled: true }],
    ]);
  });

  test("emulates focus on the page again when the debugger reattaches", async () => {
    const contents = new FakeWebContents(9009);
    contents.debugger.eventsDuringCommand = oopifTargetEvents;
    const tab = adaptWebContents(contents);
    await tab.enableFocusEmulation?.();

    contents.debugger.emitDetach();
    const before = contents.debugger.commands.length;
    await tab.withFrameDebugSessions?.(async () => undefined);

    const emulated = contents.debugger.commands
      .slice(before)
      .filter((entry) => entry.command === "Emulation.setFocusEmulationEnabled")
      .map((entry) => entry.sessionId ?? "page");
    expect(emulated.sort()).toEqual(["page", "payment", "verify"]);
  });

  test("reports a command on a frame session that detached as the frame being gone", async () => {
    const contents = new FakeWebContents(9010);
    contents.debugger.eventsDuringCommand = oopifTargetEvents;
    const tab = adaptWebContents(contents);
    contents.debugger.failWhen = (command, sessionId) => {
      if (command === "Input.dispatchMouseEvent" && sessionId === "payment") {
        return new Error("No session with given id");
      }
      if (command === "DOM.describeNode" && sessionId === "payment") {
        return new Error("Internal error");
      }
      return null;
    };

    const errors = await tab.withFrameDebugSessions?.(async (opened) => [
      await errorOf(opened[1].send("Input.dispatchMouseEvent")),
      await errorOf(opened[1].send("DOM.describeNode")),
    ]);

    expect(errors?.[0]).toBeInstanceOf(FrameGoneError);
    expect(errors?.[1]).not.toBeInstanceOf(FrameGoneError);
    expect(errors?.[1]).toMatchObject({ message: "Internal error" });
  });

  test("attaches frame sessions again after the debugger detaches, with one listener", async () => {
    const contents = new FakeWebContents(9007);
    contents.debugger.eventsDuringCommand = oopifTargetEvents;
    const tab = adaptWebContents(contents);
    await tab.withFrameDebugSessions?.(async () => undefined);

    contents.debugger.emitDetach();
    const count = await tab.withFrameDebugSessions?.(async (opened) => opened.length);

    expect(count).toBe(3);
    expect(
      contents.debugger.commands.filter(
        (entry) => entry.command === "Target.setAutoAttach" && entry.sessionId === undefined,
      ),
    ).toHaveLength(2);
    expect(contents.debugger.messageListeners.size).toBe(1);
  });

  test("fails a script whose frame is destroyed while it runs, which Electron never settles", async () => {
    const contents = new FakeWebContents(9011);
    const trap = new FakeWebFrame(2, contents.mainFrame, 2);
    trap.hangs = true;
    const [frame] = adaptWebContents(contents).getChildFrames();

    const running = frame.executeJavaScript("1");
    // The page navigates and tears the out-of-process frame down mid-script.
    trap.destroyed = true;

    await expect(running).rejects.toBeInstanceOf(FrameGoneError);
  });

  test("reports a frame that was removed or destroyed as gone", async () => {
    const contents = new FakeWebContents(9008);
    const removed = new FakeWebFrame(2, contents.mainFrame, 2);
    const destroyedMidScript = new FakeWebFrame(3, contents.mainFrame, 3);
    destroyedMidScript.failure = new Error(
      "Render frame was disposed before WebFrameMain could be accessed",
    );
    const tab = adaptWebContents(contents);
    const [removedFrame, destroyedFrame] = tab.getChildFrames();
    removed.detached = true;

    await expect(removedFrame.executeJavaScript("1")).rejects.toBeInstanceOf(FrameGoneError);
    await expect(destroyedFrame.executeJavaScript("1")).rejects.toBeInstanceOf(FrameGoneError);
    // A page's own exception passes through, even when it reads like a lifecycle message.
    for (const message of ["SyntaxError: Unexpected token", "The selected record is detached"]) {
      destroyedMidScript.failure = new Error(message);
      await expect(destroyedFrame.executeJavaScript("1")).rejects.toThrow(message);
      await expect(destroyedFrame.executeJavaScript("1")).rejects.not.toBeInstanceOf(
        FrameGoneError,
      );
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

  test("skips frames with no painted pixels and captures the first painted frame", async () => {
    const contents = new FakeWebContents(2004);
    const tab = adaptWebContents(contents);
    const controller = new AbortController();
    const capture = tab.captureFrame(controller.signal);
    const unpainted = new FakeImage(0);
    const painted = new FakeImage(255);

    contents.frameListener?.(unpainted);
    expect(contents.frameListener).not.toBeNull();
    contents.frameListener?.(painted);

    expect(await capture).toBe(painted);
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
    const contents = new FakeWebContents(22);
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

  test("IPC handler rejects missing or invalid execution context", async () => {
    let handler: ((event: unknown, ...args: unknown[]) => unknown) | null = null;
    registerBrowserAutomationIpc({
      ipc: {
        handle: (channel, listener) => {
          if (channel === "paseo:browser:execute-automation-command") {
            handler = listener;
          }
        },
      },
    });
    expect(handler).not.toBeNull();
    const host = new FakeHostWebContents(99);
    const request = {
      type: "browser.automation.execute.request",
      requestId: "req-ipc-ctx",
      workspaceId: "ws-1",
      command: { command: "list_tabs", args: {} },
    };

    for (const invalidContext of [
      undefined,
      null,
      {},
      { serverId: "", uploadRoot: null },
      { serverId: "   ", uploadRoot: null },
      { serverId: "server-a" },
      { serverId: "server-a", uploadRoot: "" },
    ]) {
      const response = await handler!({ sender: host }, request, invalidContext);
      expect(response).toEqual({
        requestId: "req-ipc-ctx",
        ok: false,
        error: {
          code: "browser_unsupported",
          message: expect.stringMatching(/context/i),
          retryable: false,
        },
      });
    }
  });
});

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

function contextsOf(sessions: FrameDebugSession[]): FrameExecutionContext[][] {
  return sessions.map((session) => session.contexts);
}

const IFRAME_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: "iframe" }],
};

/**
 * A page with a payment OOPIF whose own OOPIF is a verification frame, plus a worker that must
 * not get a frame session. Each session reports its default and non-default contexts. Like
 * Electron, events from the page itself carry an empty session id.
 */
function oopifTargetEvents(command: string, sessionId: string | undefined): FakeDebuggerEvent[] {
  const attached = (childSessionId: string, type: string) => ({
    method: "Target.attachedToTarget",
    params: { sessionId: childSessionId, targetInfo: { type } },
    sessionId: sessionId ?? "",
  });
  const context = (id: number, isDefault: boolean, frameId: string) => ({
    method: "Runtime.executionContextCreated",
    params: { context: { id, auxData: { isDefault, frameId } } },
    sessionId: sessionId ?? "",
  });
  if (command === "Target.setAutoAttach" && sessionId === undefined) {
    return [attached("payment", "iframe"), attached("worker", "worker")];
  }
  if (command === "Target.setAutoAttach" && sessionId === "payment") {
    return [attached("verify", "iframe")];
  }
  if (command === "Runtime.enable" && sessionId === undefined) {
    return [context(1, true, "MAIN"), context(2, false, "MAIN")];
  }
  if (command === "Runtime.enable" && sessionId === "payment") {
    return [context(3, true, "PAYMENT")];
  }
  if (command === "Runtime.enable" && sessionId === "payment-2") {
    return [context(7, true, "PAYMENT-2")];
  }
  if (command === "Runtime.enable" && sessionId === "verify") {
    return [context(5, true, "VERIFY"), context(6, true, "VERIFY-2")];
  }
  return [];
}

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
