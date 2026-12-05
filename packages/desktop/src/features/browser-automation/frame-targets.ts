import type { CdpCommandSender, CdpSessionQueue } from "./cdp-session-queue.js";
import {
  FrameGoneError,
  isFrameGone,
  isTargetLossError,
  type FrameDebugSession,
  type FrameExecutionContext,
} from "./frames.js";

type DebuggerMessageListener = (
  event: unknown,
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
) => void;

export interface FrameTargetsDebugger {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  sendCommand(
    command: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown>;
  on?(event: "message", listener: DebuggerMessageListener): void;
  on?(event: "detach", listener: () => void): void;
}

export const IFRAME_AUTO_ATTACH = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true,
  filter: [{ type: "iframe" }],
};

interface IframeSession {
  parentSessionId: string | null;
}

// The CDP sessions of one tab's out-of-process iframes. Out-of-process frames are attached for as
// long as the tab's debugger stays attached, and the listener that records them lives as long:
// attaching per command and detaching after left frames that appeared in between unrecorded, and
// emulated focus ends when its session detaches, which blurs the frame.
//
// Runtime is enabled only while a task runs, to list each frame's main-world context.
export class FrameTargets {
  private started: Promise<void> | null = null;
  private readonly sessions = new Map<string, IframeSession>();
  private readonly pending = new Set<Promise<unknown>>();
  private focusEmulation = false;
  private listening = false;
  // Default contexts by session (null for the page), recorded while a task runs.
  private contexts: Map<string | null, FrameExecutionContext[]> | null = null;

  public constructor(
    private readonly debuggerApi: FrameTargetsDebugger,
    private readonly cdpQueue: CdpSessionQueue,
    private readonly warn: (message: string, error: unknown) => void,
  ) {}

  public async withSessions<T>(task: (sessions: FrameDebugSession[]) => Promise<T>): Promise<T> {
    await this.start();
    await this.settle();
    const contexts = new Map<string | null, FrameExecutionContext[]>();
    this.contexts = contexts;
    const enabled: Array<string | null> = [];
    try {
      for (const sessionId of [null, ...this.sessions.keys()]) {
        // A sibling frame can detach mid-discovery; its session is skipped, not fatal.
        try {
          await this.sender(sessionId)("Runtime.enable");
          enabled.push(sessionId);
        } catch (error) {
          this.warnUnlessGone("Runtime.enable", error);
        }
      }
      return await task(
        enabled.map((sessionId) => ({
          send: this.sender(sessionId),
          get contexts() {
            return contexts.get(sessionId) ?? [];
          },
        })),
      );
    } finally {
      this.contexts = null;
      for (const sessionId of enabled) {
        await this.sender(sessionId)("Runtime.disable").catch((error: unknown) =>
          this.warnUnlessGone("Runtime.disable", error),
        );
      }
    }
  }

  public async enableFocusEmulation(): Promise<void> {
    await this.start();
    await this.settle();
    // Sessions that attach from here on emulate focus as they are prepared.
    this.focusEmulation = true;
    await this.sender(null)("Emulation.setFocusEmulationEnabled", { enabled: true });
    for (const sessionId of this.sessions.keys()) {
      await this.emulateFocus(sessionId);
    }
  }

  public listSessionIds(): string[] {
    return [...this.sessions.keys()];
  }

  private start(): Promise<void> {
    if (!this.started) {
      this.started = this.begin().catch((error: unknown) => {
        this.started = null;
        throw error;
      });
    }
    return this.started;
  }

  private async begin(): Promise<void> {
    this.listen();
    await this.sender(null)("Target.setAutoAttach", IFRAME_AUTO_ATTACH);
    // After a detach and reattach, the page needs emulation again like each frame that reattaches.
    if (this.focusEmulation) {
      await this.emulateFocus(null);
    }
  }

  // Registered once: the debugger keeps its listeners across a detach and a later reattach.
  private listen(): void {
    if (this.listening) {
      return;
    }
    if (!this.debuggerApi.on) {
      throw new Error("The browser debugger does not report CDP events");
    }
    this.listening = true;
    this.debuggerApi.on("message", (_event, method, params, sessionId) =>
      // Electron reports the page's own events with an empty session id.
      this.handleMessage(method, params ?? {}, sessionId || null),
    );
    // A detach ends every session and the auto-attach setting with it; the next task starts over.
    this.debuggerApi.on("detach", () => {
      this.sessions.clear();
      this.started = null;
    });
  }

  private handleMessage(
    method: string,
    params: Record<string, unknown>,
    sessionId: string | null,
  ): void {
    if (method === "Target.attachedToTarget") {
      const attached = readIframeSessionId(params);
      if (attached !== null) {
        this.sessions.set(attached, { parentSessionId: sessionId });
        this.track(this.prepare(attached));
      }
      return;
    }
    if (method === "Target.detachedFromTarget" && typeof params.sessionId === "string") {
      this.forget(params.sessionId);
      return;
    }
    this.recordContextEvent(method, params, sessionId);
  }

  private recordContextEvent(
    method: string,
    params: Record<string, unknown>,
    sessionId: string | null,
  ): void {
    const contexts = this.contexts;
    if (!contexts) {
      return;
    }
    const current = contexts.get(sessionId) ?? [];
    if (method === "Runtime.executionContextCreated") {
      const context = readDefaultContext(params);
      if (context) contexts.set(sessionId, [...current, context]);
    } else if (method === "Runtime.executionContextDestroyed") {
      const id = params.executionContextId;
      contexts.set(
        sessionId,
        current.filter((context) => context.id !== id),
      );
    } else if (method === "Runtime.executionContextsCleared") {
      contexts.set(sessionId, []);
    }
  }

  // A new iframe session attaches its own out-of-process children, and emulates focus once the
  // page does.
  private async prepare(sessionId: string): Promise<void> {
    try {
      await this.sender(sessionId)("Target.setAutoAttach", IFRAME_AUTO_ATTACH);
      if (this.focusEmulation) {
        await this.emulateFocus(sessionId);
      }
    } catch (error) {
      this.warnUnlessGone("Target.setAutoAttach", error);
    }
  }

  private async emulateFocus(sessionId: string | null): Promise<void> {
    await this.sender(sessionId)("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(
      (error: unknown) => this.warnUnlessGone("Emulation.setFocusEmulationEnabled", error),
    );
  }

  private forget(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.contexts?.delete(sessionId);
    for (const [childId, child] of this.sessions) {
      if (child.parentSessionId === sessionId) {
        this.forget(childId);
      }
    }
  }

  private track(work: Promise<unknown>): void {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  private async settle(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled(this.pending);
    }
  }

  // A frame that navigated or closed has already detached its session; anything else is a fault.
  private warnUnlessGone(command: string, error: unknown): void {
    if (isFrameGone(error)) {
      return;
    }
    this.warn(`[browser-automation] ${command} failed for a frame session`, error);
  }

  // Commands fail with FrameGoneError when their session detached or the context they name was
  // destroyed, so callers can tell a frame that went away from a fault.
  private sender(sessionId: string | null): CdpCommandSender {
    return (command, params) =>
      this.cdpQueue.run(async () => {
        if (!this.debuggerApi.isAttached()) {
          this.debuggerApi.attach("1.3");
        }
        try {
          return await (sessionId === null
            ? this.debuggerApi.sendCommand(command, params ?? {})
            : this.debuggerApi.sendCommand(command, params ?? {}, sessionId));
        } catch (error) {
          const detached = sessionId !== null && !this.sessions.has(sessionId);
          throw detached || isTargetLossError(error) ? new FrameGoneError(error) : error;
        }
      });
  }
}

function readIframeSessionId(params: Record<string, unknown>): string | null {
  const targetInfo = params.targetInfo;
  if (typeof params.sessionId !== "string" || !isRecord(targetInfo)) {
    return null;
  }
  return targetInfo.type === "iframe" ? params.sessionId : null;
}

function readDefaultContext(params: Record<string, unknown>): FrameExecutionContext | null {
  const context = params.context;
  if (!isRecord(context) || typeof context.id !== "number") {
    return null;
  }
  const auxData = context.auxData;
  if (!isRecord(auxData) || auxData.isDefault !== true || typeof auxData.frameId !== "string") {
    return null;
  }
  return { id: context.id, frameId: auxData.frameId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
