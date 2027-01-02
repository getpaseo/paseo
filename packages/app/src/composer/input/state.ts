import { appendTranscript } from "@/utils/append-transcript";
import type { SendShortcut } from "@/hooks/use-settings";
import { isDaemonConnectionLostError } from "@/utils/daemon-connection-error";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ActiveTurnBehavior } from "@getpaseo/protocol/messages";
import type { PromptReservedKey } from "@/rich-text";
import type { MessagePayload, TextReplacement } from "@/composer/types";

export type SendBehavior = ActiveTurnBehavior | "queue";

export function resolveActiveSendBehavior(
  sendBehavior: SendBehavior,
  hasPendingPermission: boolean,
  hostHasMessageQueue: boolean,
): SendBehavior {
  if (sendBehavior !== "queue") return sendBehavior;
  if (hasPendingPermission) return "interrupt";
  // COMPAT(agentMessageQueue): added in v0.18.2, remove gate after 2027-06-01.
  // Steering keeps the running turn alive on a host that cannot hold the message.
  return hostHasMessageQueue ? "queue" : "steer";
}

interface ComposerSurfaceState {
  opacity: 0 | 1;
  pointerEvents: "auto" | "none";
}

export interface ComposerSurfacePresentation {
  input: ComposerSurfaceState;
  overlay: ComposerSurfaceState;
}

const INPUT_PRESENTATION: ComposerSurfacePresentation = {
  input: { opacity: 1, pointerEvents: "auto" },
  overlay: { opacity: 0, pointerEvents: "none" },
};

const OVERLAY_PRESENTATION: ComposerSurfacePresentation = {
  input: { opacity: 0, pointerEvents: "none" },
  overlay: { opacity: 1, pointerEvents: "auto" },
};

export function resolveComposerSurfacePresentation(
  showOverlay: boolean,
): ComposerSurfacePresentation {
  return showOverlay ? OVERLAY_PRESENTATION : INPUT_PRESENTATION;
}

interface StopRealtimeVoiceContext {
  voice: { stopVoice: () => Promise<unknown> } | null | undefined;
  isRealtimeVoiceForCurrentAgent: boolean;
  isAgentRunning: boolean;
  client: Pick<DaemonClient, "isConnected" | "cancelAgent"> | null;
  voiceAgentId: string | undefined;
}

interface SendActionContext {
  defaultSendBehavior: SendBehavior;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  handleSendMessage: () => void;
  handleQueueMessage: () => void;
}

interface DictationTranscriptContext {
  isSubmitDisabled: boolean;
  value: string;
  defaultSendBehavior: SendBehavior;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  onSubmit: (payload: MessagePayload) => void;
  replaceText: (text: string) => void;
  attachments: MessagePayload["attachments"];
  cwd: string;
  autoSend: boolean;
}

export function applyDictationTranscript(text: string, ctx: DictationTranscriptContext): void {
  if (!text) return;
  const nextValue = appendTranscript(ctx.value, text);

  ctx.replaceText(nextValue);
  if (!ctx.autoSend || ctx.isSubmitDisabled) return;

  if (ctx.defaultSendBehavior === "queue" && ctx.isAgentRunning && ctx.onQueue) {
    ctx.onQueue({ text: nextValue, attachments: ctx.attachments, cwd: ctx.cwd });
    ctx.replaceText("");
    return;
  }

  ctx.onSubmit({
    text: nextValue,
    attachments: ctx.attachments,
    cwd: ctx.cwd,
    forceSend: ctx.isAgentRunning || undefined,
  });
}

/** What the composer's keyboard actions ask the message input to do. */
export type MessageInputKeyboardActionKind =
  | "focus"
  | "send"
  | "dictation-toggle"
  | "dictation-cancel"
  | "dictation-confirm"
  | "voice-toggle"
  | "voice-mute-toggle"
  | "mode-cycle"
  | "model-toggle"
  | "effort-cycle";

interface MessageInputKeyboardActions {
  /** Active when dictation is in a failed or empty state awaiting Retry or Discard. */
  dictationDecision: {
    retry: () => void | Promise<void>;
    discard: () => void;
  } | null;
  focusInput: () => void;
  isDictationRecording: () => boolean;
  isDictationProcessing?: () => boolean;
  confirmDictationAndSend: () => void | Promise<void>;
  cancelDictation: () => void | Promise<void>;
  startDictation: () => void | Promise<void>;
  toggleRealtimeVoice: () => void;
  isRealtimeVoiceActive: boolean;
  toggleRealtimeVoiceMute: () => void;
}

export function computeCanStartDictation(input: {
  isReadyForDictation: boolean | undefined;
  disabled: boolean;
  dictationUnavailableMessage: string | null | undefined;
}): boolean {
  return (
    input.isReadyForDictation !== false && !input.disabled && !input.dictationUnavailableMessage
  );
}

export function runDefaultSendAction(ctx: SendActionContext): void {
  if (ctx.defaultSendBehavior === "queue" && ctx.isAgentRunning && ctx.onQueue) {
    ctx.handleQueueMessage();
    return;
  }
  ctx.handleSendMessage();
}

export type AlternateSendAction = "queue" | "send";

/**
 * What Mod+Enter and a long-press on Send do instead of the default send. Null while
 * no turn is running, where both fall back to the default send.
 */
export function resolveAlternateSendAction(
  ctx: Pick<SendActionContext, "defaultSendBehavior" | "isAgentRunning" | "onQueue">,
): AlternateSendAction | null {
  if (!ctx.isAgentRunning || !ctx.onQueue) return null;
  return ctx.defaultSendBehavior === "queue" ? "send" : "queue";
}

export function runAlternateSendAction(ctx: SendActionContext): void {
  const action = resolveAlternateSendAction(ctx);
  if (action === "queue") {
    ctx.handleQueueMessage();
    return;
  }
  if (action === "send") {
    ctx.handleSendMessage();
    return;
  }
  runDefaultSendAction(ctx);
}

export type MessageInputEnterAction = "alternate-send" | "default-send";

export interface MessageInputEnterContext {
  submitOnEnter: boolean;
  sendShortcut: SendShortcut;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
}

export interface ComposerReservedKeysContext {
  callerReservedKeys?: readonly PromptReservedKey[];
  submitOnEnter: boolean;
  sendShortcut: SendShortcut;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
}

const EMPTY_RESERVED_KEYS: readonly PromptReservedKey[] = [];

/**
 * Resolves the full set of keys the editor should reserve synchronously before handling them,
 * combining caller-owned keys (autocomplete / recall) with `Mod+Enter` when it sends or queues.
 */
export function resolveComposerReservedKeys(
  ctx: ComposerReservedKeysContext,
): readonly PromptReservedKey[] {
  const modEnterAction = resolveMessageInputEnterAction({
    submitOnEnter: ctx.submitOnEnter,
    sendShortcut: ctx.sendShortcut,
    shiftKey: false,
    metaKey: true,
    ctrlKey: false,
    isAgentRunning: ctx.isAgentRunning,
    onQueue: ctx.onQueue,
  });
  const base = ctx.callerReservedKeys;
  const hasBase = base !== undefined && base.length > 0;
  if (modEnterAction === null) {
    return hasBase ? base : EMPTY_RESERVED_KEYS;
  }
  if (!hasBase) {
    return ["Mod+Enter"];
  }
  if (base.includes("Mod+Enter")) {
    return base;
  }
  return [...base, "Mod+Enter"];
}

export function resolveMessageInputEnterAction(
  ctx: MessageInputEnterContext,
): MessageInputEnterAction | null {
  if (!ctx.submitOnEnter) return null;
  if (ctx.shiftKey) return null;
  const hasModifier = ctx.metaKey || ctx.ctrlKey;
  if (ctx.sendShortcut === "mod-enter") return hasModifier ? "default-send" : null;
  if (hasModifier && ctx.isAgentRunning && ctx.onQueue) return "alternate-send";
  return "default-send";
}

function runProcessingDictationKeyboardAction(
  action: MessageInputKeyboardActionKind,
  cancelDictation: () => void | Promise<void>,
): boolean | null {
  if (action === "dictation-cancel") {
    void cancelDictation();
    return true;
  }
  if (action === "dictation-toggle" || action === "dictation-confirm" || action === "send") {
    return true;
  }
  return null;
}

export function runMessageInputKeyboardAction(
  action: MessageInputKeyboardActionKind,
  actions: MessageInputKeyboardActions,
): boolean {
  if (actions.dictationDecision) {
    if (action === "dictation-confirm") return false;
    if (action === "dictation-cancel") actions.dictationDecision.discard();
    if (action === "dictation-toggle") void actions.dictationDecision.retry();
    return true;
  }
  if (actions.isDictationProcessing?.()) {
    const handled = runProcessingDictationKeyboardAction(action, actions.cancelDictation);
    if (handled !== null) return handled;
  }
  if (action === "focus") {
    actions.focusInput();
    return true;
  }
  if (action === "send" || action === "dictation-confirm") {
    if (actions.isDictationRecording()) {
      void actions.confirmDictationAndSend();
      return true;
    }
    return false;
  }
  if (action === "voice-toggle") {
    actions.toggleRealtimeVoice();
    return true;
  }
  if (action === "voice-mute-toggle") {
    if (actions.isRealtimeVoiceActive) {
      actions.toggleRealtimeVoiceMute();
    }
    return true;
  }
  if (action === "dictation-cancel") {
    if (actions.isDictationRecording()) {
      void actions.cancelDictation();
      return true;
    }
    return false;
  }
  if (action === "dictation-toggle") {
    if (actions.isDictationRecording()) {
      void actions.confirmDictationAndSend();
    } else {
      void actions.startDictation();
    }
    return true;
  }
  return false;
}

export async function stopRealtimeVoice(ctx: StopRealtimeVoiceContext): Promise<void> {
  if (!ctx.voice || !ctx.isRealtimeVoiceForCurrentAgent) return;

  if (ctx.isAgentRunning && ctx.client?.isConnected && ctx.voiceAgentId) {
    try {
      await ctx.client.cancelAgent(ctx.voiceAgentId);
    } catch (error) {
      if (!isDaemonConnectionLostError(error)) {
        throw error;
      }
    }
  }

  await ctx.voice.stopVoice();
}

/**
 * Put the fullscreen glyph's visible right edge on the text rail, letting its
 * hit area extend into the padding. Both Lucide glyphs reach x21 of 24 and use
 * the default 2-unit stroke (one viewBox unit beyond the path).
 */
export function resolveGlyphRailOffset(input: {
  controlSize: number;
  glyphIconSize: number;
}): number {
  const inkInset = (input.controlSize - input.glyphIconSize) / 2 + (2 * input.glyphIconSize) / 24;
  return -inkInset;
}

export function resolveComposerSurfaceText(
  liveText: string,
  replacement: TextReplacement,
  appliedReplacementKey: string,
): string {
  return replacement.key === appliedReplacementKey ? liveText : replacement.text;
}

/**
 * The prompt editor's reset key. A loaded draft starts a fresh undo history; a rewrite of the text
 * the user is editing stays one undo step in it.
 */
export function resolvePromptResetKey(currentKey: string, replacement: TextReplacement): string {
  return replacement.kind === "replace" ? currentKey : replacement.key;
}

/** A retained caret must fit the text the remounted editor shows. */
export function resolveRetainedSelection(
  retained: { start: number; end: number },
  textLength: number,
): { start: number; end: number } {
  const end = Math.min(Math.max(retained.end, 0), textLength);
  const start = Math.min(Math.max(retained.start, 0), end);
  return { start, end };
}

/**
 * Whether plain Enter (or Mod+Enter) submits from the composer. Requires a runtime
 * with configurable desktop send keys plus a hardware keyboard or Electron host,
 * regardless of window width.
 */
export function resolveShouldSubmitOnEnter(input: {
  supportsConfigurableComposerSendKeys: boolean;
  hasHardwareKeyboard: boolean;
  isElectron: boolean;
}): boolean {
  return (
    input.supportsConfigurableComposerSendKeys && (input.hasHardwareKeyboard || input.isElectron)
  );
}

/**
 * On non-web desktop runtimes (GPUI), setting `submitBehavior="submit"` sends on plain Return
 * while Shift+Return inserts a newline. Web handles Return in `onKeyPress` instead.
 */
export function resolveComposerSubmitBehavior(
  shouldSubmitOnEnter: boolean,
  sendShortcut: SendShortcut,
  isWebRuntime: boolean,
): "submit" | undefined {
  if (!shouldSubmitOnEnter || sendShortcut !== "enter" || isWebRuntime) return undefined;
  return "submit";
}
