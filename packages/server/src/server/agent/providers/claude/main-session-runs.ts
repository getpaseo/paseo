import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

/** Whose work a frame on Claude's main stream belongs to. */
export type MainSessionOwner =
  /** Nothing is running. The frame reports on the session, not on a turn. */
  | { kind: "none" }
  /** One of our prompts. */
  | { kind: "prompt"; promptId: string }
  /** Claude itself: a wake-up after background work, a schedule, a steer read too late to merge. */
  | { kind: "autonomous" }
  /** Work we stopped. Claude is still winding it down. */
  | { kind: "stopped" }
  /** Claude dropped this prompt, and no result will follow. */
  | { kind: "dropped"; promptId: string };

export interface ClaudeCommandLifecycle {
  messageId: string;
  /** "cancelled" is terminal too: API errors, interrupts and "now" pre-emption end a message. */
  state: "queued" | "started" | "completed" | "cancelled";
}

interface WaitingMessage {
  kind: "prompt" | "steer";
  /** False while Claude is still starting up and we hold the message back. */
  sent: boolean;
  stopped: boolean;
  /** The user answered with this steer instead of deciding what Claude had asked. */
  supersedesPermissions: boolean;
}

interface Run {
  openedBy: string | null;
  promptId: string | null;
  stopped: boolean;
}

/**
 * Tells which message each stretch of Claude's main-session output answers.
 *
 * Claude works in runs. A run opens when Claude starts a message we sent, or with a bare
 * system/init when Claude wakes up on its own, and closes with exactly one result. Claude names the
 * message it starts and finishes in command_lifecycle frames, so a prompt queued behind a wake-up,
 * or behind a run we stopped, never claims their output.
 *
 * Claude Code before 2.1.207 sends no lifecycle frames. There the newest prompt owns whatever Claude
 * does next, even when that is still a wake-up: Claude may have merged the prompt into it.
 */
export class ClaudeMainSessionRuns {
  /** Messages Claude has not started. SDK message ids are private to the Claude adapter. */
  private readonly waiting = new Map<string, WaitingMessage>();
  private run: Run | null = null;
  private announcesMessages = false;
  private settledListeners: Array<() => void> = [];

  /** Registers a prompt that is held back until markSent. */
  holdPrompt(messageId: string): void {
    this.waiting.set(messageId, {
      kind: "prompt",
      sent: false,
      stopped: false,
      supersedesPermissions: false,
    });
  }

  addSteer(messageId: string, options: { supersedesPermissions: boolean }): void {
    this.waiting.set(messageId, { kind: "steer", sent: true, stopped: false, ...options });
  }

  markSent(messageId: string): void {
    const message = this.waiting.get(messageId);
    if (message) message.sent = true;
  }

  isHeldBack(messageId: string): boolean {
    return this.waiting.get(messageId)?.sent === false;
  }

  discardIfHeldBack(messageId: string): void {
    if (this.isHeldBack(messageId)) this.remove(messageId);
  }

  /** Forgets a message Claude will never start. */
  remove(messageId: string): void {
    this.waiting.delete(messageId);
    this.notifyIfSettled();
  }

  /** The Claude process is gone. Only a message it was never sent can still run. */
  reset(): void {
    for (const [messageId, message] of this.waiting) {
      if (message.sent) this.waiting.delete(messageId);
    }
    this.run = null;
    this.announcesMessages = false;
    this.notifyIfSettled();
  }

  get isIdle(): boolean {
    return this.run === null && this.waiting.size === 0;
  }

  get hasWaitingSteer(): boolean {
    return [...this.waiting.values()].some((message) => message.kind === "steer");
  }

  /** Claude has yet to read a steer that supersedes whatever it asks permission for meanwhile. */
  get supersedesPermissions(): boolean {
    return [...this.waiting.values()].some(
      (message) => message.supersedesPermissions && !message.stopped,
    );
  }

  /** Whose work Claude's main session is doing now. */
  get owner(): MainSessionOwner {
    if (!this.run) return { kind: "none" };
    if (this.run.stopped) return { kind: "stopped" };
    if (this.run.promptId) return { kind: "prompt", promptId: this.run.promptId };
    return { kind: "autonomous" };
  }

  /** Follows the stream by one frame and tells whose it is. */
  observe(message: SDKMessage): MainSessionOwner {
    const lifecycle = readClaudeCommandLifecycle(message);
    if (lifecycle) {
      this.announcesMessages = true;
      return this.observeLifecycle(lifecycle);
    }
    if (isIdleState(message)) {
      this.observeIdle();
      return this.owner;
    }
    this.openRun(message);
    const owner = this.owner;
    if (message.type === "result") this.closeRun();
    return owner;
  }

  /**
   * Marks everything Claude was sent as stopped, and returns the messages it may still be holding.
   * Whatever they produce from here on is "stopped".
   */
  stop(): string[] {
    const messageIds: string[] = [];
    for (const [messageId, message] of this.waiting) {
      if (!message.sent) continue;
      message.stopped = true;
      messageIds.push(messageId);
    }
    if (this.run) this.run.stopped = true;
    return messageIds;
  }

  get hasStoppedWork(): boolean {
    return (
      this.run?.stopped === true || [...this.waiting.values()].some((message) => message.stopped)
    );
  }

  /** Resolves once nothing that was stopped can run any more. */
  stoppedWorkSettled(): Promise<void> {
    if (!this.hasStoppedWork) return Promise.resolve();
    return new Promise((resolve) => {
      this.settledListeners.push(resolve);
    });
  }

  private observeLifecycle({ messageId, state }: ClaudeCommandLifecycle): MainSessionOwner {
    if (state === "queued") return this.owner;
    const message = this.waiting.get(messageId);
    this.waiting.delete(messageId);
    if (state === "started") {
      this.startMessage(messageId, message);
      return this.owner;
    }
    // A result closes its run before the message that opened it ends, so a run still open here
    // gets none. A message Claude merged into the run ends first and leaves it open.
    const endsRun = state === "cancelled" && this.run?.openedBy === messageId;
    const neverStarted = state === "cancelled" && message?.kind === "prompt" && !message.stopped;
    const dropped =
      neverStarted || (endsRun && this.run?.promptId === messageId && !this.run.stopped);
    if (endsRun) this.closeRun();
    this.notifyIfSettled();
    return dropped ? { kind: "dropped", promptId: messageId } : this.owner;
  }

  private startMessage(messageId: string, message: WaitingMessage | undefined): void {
    const promptId = message?.kind === "prompt" ? messageId : null;
    const stopped = message?.stopped ?? false;
    if (!this.run) {
      this.run = { openedBy: messageId, promptId, stopped };
    } else if (promptId) {
      // Claude merged the prompt into the run, and the rest of the run answers it.
      this.run.promptId = promptId;
      this.run.stopped = stopped;
    }
    this.notifyIfSettled();
  }

  private openRun(message: SDKMessage): void {
    if (!this.announcesMessages && this.claimForNewestPrompt(message)) return;
    if (isClaudeTurnInit(message) && !this.run) {
      this.run = { openedBy: null, promptId: null, stopped: false };
    }
  }

  private claimForNewestPrompt(message: SDKMessage): boolean {
    const isWork = isTurnOutput(message) && message.type !== "user";
    const isTaken = this.run !== null && (this.run.stopped || this.run.promptId !== null);
    if (!isClaudeTurnInit(message) && (!isWork || isTaken)) return false;
    const prompts = [...this.waiting].filter(([, waiting]) => waiting.kind === "prompt");
    // An error while a stopped prompt is still out is how that one ends, not the prompt behind it.
    const failed = message.type === "result" && message.subtype !== "success";
    const stoppedPrompt = failed ? prompts.find(([, waiting]) => waiting.stopped) : undefined;
    const claimant = stoppedPrompt ?? prompts.at(-1);
    if (!claimant) return false;
    const [messageId, { stopped }] = claimant;
    this.waiting.delete(messageId);
    this.run = { openedBy: messageId, promptId: messageId, stopped };
    this.notifyIfSettled();
    return true;
  }

  /**
   * Idle can trail the previous turn and land just after a new prompt, so it never ends a prompt's
   * run. Without lifecycle frames it is the only sign that a stopped prompt is over, or that Claude
   * has read a steer.
   */
  private observeIdle(): void {
    if (!this.announcesMessages) {
      for (const [messageId, message] of this.waiting) {
        if (message.stopped) this.waiting.delete(messageId);
      }
      if (this.run?.stopped) this.run = null;
    }
    if (this.run?.promptId === null) this.run = null;
    const hasPrompt = [...this.waiting.values()].some((message) => message.kind === "prompt");
    if (!this.announcesMessages && !this.run && !hasPrompt) this.waiting.clear();
    this.notifyIfSettled();
  }

  private closeRun(): void {
    this.run = null;
    this.notifyIfSettled();
  }

  private notifyIfSettled(): void {
    if (this.hasStoppedWork) return;
    const listeners = this.settledListeners;
    this.settledListeners = [];
    for (const listener of listeners) listener();
  }
}

/** Runtime-only Claude frames are validated here because the SDK's public union omits them. */
export function readClaudeCommandLifecycle(message: unknown): ClaudeCommandLifecycle | null {
  const frame = message as { type?: unknown; command_uuid?: unknown; state?: unknown };
  if (frame.type !== "command_lifecycle" || typeof frame.command_uuid !== "string") return null;
  switch (frame.state) {
    case "queued":
    case "started":
    case "completed":
    case "cancelled":
      return { messageId: frame.command_uuid, state: frame.state };
    default:
      return null;
  }
}

/**
 * Claude opens every main-session turn with system/init and closes it with exactly one result:
 * a prompt, a wake-up after background work, a slash command, an API error. Background subagents
 * never emit either on the main stream.
 */
export function isClaudeTurnInit(message: SDKMessage): boolean {
  return message.type === "system" && message.subtype === "init";
}

/** The main session's own words, tools and result, as opposed to a subagent's or a status frame. */
export function isTurnOutput(message: SDKMessage): boolean {
  if (message.type === "result") return true;
  if (message.type !== "assistant" && message.type !== "user" && message.type !== "stream_event") {
    return false;
  }
  return !message.parent_tool_use_id;
}

function isIdleState(message: SDKMessage): boolean {
  return (
    message.type === "system" &&
    message.subtype === "session_state_changed" &&
    message.state === "idle"
  );
}
