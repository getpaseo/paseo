import {
  supportsConfigurableComposerSendKeys,
  useHardwareKeyboardPresent,
  useKeyboardFocusSurface,
  useShortcutKeys,
} from "@/keyboard";
import type { SendShortcut } from "@/hooks/use-settings";
import { useKeyedState } from "@/hooks/use-keyed-state";
import { useStableEvent } from "@/hooks/use-stable-event";
import { buildComposerTargetKey } from "@/composer/target-key";
import {
  useComposerEditingSession,
  useComposerFullscreen,
  type ComposerEditingSession,
} from "@/composer/editing-session";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { View, Platform, Text, useWindowDimensions, type LayoutChangeEvent } from "react-native";
import {
  useState,
  useRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useMemo,
  forwardRef,
  memo,
} from "react";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { Theme } from "@/styles/theme";
import {
  controlSizingForLayout,
  TOOLBAR_CONTROL_GAP,
  TOOLBAR_CONTROL_HEIGHT,
  TOOLBAR_DISC_GLYPH_SIZES,
  TOOLBAR_DISC_SIZE,
  toolbarGlyphsFor,
  toolbarGlyphTone,
  type ToolbarGlyph,
  toolbarSlot,
} from "@/components/ui/control-geometry";
import { bySizing } from "@/components/ui/control-sizing";
import {
  COMPOSER_BORDER_WIDTH,
  COMPOSER_PADDING_BOTTOM,
  COMPOSER_PADDING_HORIZONTAL,
  COMPOSER_CORNER_RADIUS,
  COMPOSER_PADDING_TOP,
  COMPOSER_ROW_GAP,
  composerToolbarOverhang,
  resolveComposerLeadingEdge,
} from "@/composer/input/toolbar-rails";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import Mic from "lucide-react-native/icons/mic";
import MicOff from "lucide-react-native/icons/mic-off";
import CornerDownLeft from "lucide-react-native/icons/corner-down-left";
import Plus from "lucide-react-native/icons/plus";
import Square from "lucide-react-native/icons/square";
import * as Haptics from "expo-haptics";
import { awaitsDictationDecision, useDictation } from "@/hooks/use-dictation";
import { hasFinePointer } from "@/hooks/pointer-capabilities";
import { DictationOverlay } from "@/components/dictation-controls";
import { RealtimeVoiceOverlay } from "@/components/realtime-voice-overlay";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useSessionStore } from "@/stores/session-store";
import { useVoiceOptional } from "@/contexts/voice-context";
import { useToast } from "@/contexts/toast-context";
import { resolveVoiceUnavailableMessage } from "@/utils/server-info-capabilities";
import { collectImageFiles, filesToImageAttachments } from "@/utils/image-attachments-from-files";
import { isRasterImageFile } from "@/attachments/file-types";
import type { ComposerAttachment } from "@/attachments/types";
import type { ImageAttachment, MessagePayload, TextReplacement } from "@/composer/types";
import { focusWithRetries } from "@/utils/web-focus";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Shortcut } from "@/components/ui/shortcut";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useIosHardwareKeyboardSubmit } from "@/hooks/use-ios-hardware-keyboard-submit";
import { formatShortcut, type ShortcutKey } from "@/utils/format-shortcut";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { getIsElectron, isNative, isWeb } from "@/constants/platform";
import { composerMinInputHeight } from "@/constants/presentation";
import { supportsTouchHaptics } from "@/constants/touch-timing";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useComposerKeyboardScope } from "@/composer/keyboard-scope";
import { applyOrDeferLayoutUpdate, useLayoutCommitDeferral } from "@/utils/layout-commit-deferral";
import { RenderProfile } from "@/utils/render-profiler";
import { ComposerInputPresentation } from "./presentation";
import { resolveComposerInputMode, type ComposerInputMode } from "@/composer/input-mode";
import { convertLinkedPasteToMarkdown } from "@/composer/pasted-text";
import type { NativePastedFile } from "@/composer/native-pasted-image";
import {
  PromptEditor,
  type PromptEditorAppearance,
  type PromptEditorHandle,
  type PromptKeyEvent,
  type PromptLanguage,
  type PromptPaste,
  type PromptReplaceOptions,
  type PromptSelection,
} from "@/rich-text";
import { composerLineHeight } from "@/composer/line-height";
import {
  resolveSendTooltipLabel,
  resolveSubmitAccessibilityHint,
  resolveSubmitAccessibilityLabel,
  resolveVoiceAccessibilityLabel,
  resolveVoiceTooltipText,
} from "./labels";
import {
  applyDictationTranscript,
  computeCanStartDictation,
  resolveAlternateSendAction,
  resolveComposerSubmitBehavior,
  resolveComposerSurfacePresentation,
  resolveComposerSurfaceText,
  resolvePromptResetKey,
  shouldResetPromptInput,
  resolveMessageInputEnterAction,
  resolveRetainedSelection,
  resolveShouldSubmitOnEnter,
  runAlternateSendAction,
  runDefaultSendAction,
  runMessageInputKeyboardAction,
  stopRealtimeVoice,
  type MessageInputKeyboardActionKind,
} from "./state";

const DEFAULT_SEND_KEYS: ShortcutKey[][] = [["Enter"]];
const MOD_ENTER_SEND_KEYS: ShortcutKey[][] = [["mod", "Enter"]];

function resolveSendKeys(sendShortcut: SendShortcut): ShortcutKey[][] {
  return sendShortcut === "mod-enter" ? MOD_ENTER_SEND_KEYS : DEFAULT_SEND_KEYS;
}

export interface AttachmentMenuItem {
  id: string;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  icon?: React.ReactElement | null;
}

export interface ComposerInputSnapshot {
  text: string;
  selection: { start: number; end: number };
}

export interface ComposerKeyPressEvent {
  key: string;
  /** Shift, Alt, Ctrl, or Meta was held. */
  hasModifier: boolean;
  preventDefault: () => void;
  input: ComposerInputSnapshot;
}

export interface MessageInputProps {
  editingSession?: ComposerEditingSession;
  submissionError?: React.ReactNode;
  value: string;
  onChangeText: (text: string) => void;
  onSubmit: (payload: MessagePayload) => void;
  /** When true, the submit button is enabled even without text or images (e.g. external attachment selected). */
  hasExternalContent?: boolean;
  /** When true, the submit button stays visible and can submit even with no content. */
  allowEmptySubmit?: boolean;
  /** Optional accessibility label for the primary submit button. */
  submitButtonAccessibilityLabel?: string;
  /** Optional testID for the primary submit button. */
  submitButtonTestID?: string;
  submitIcon?: "arrow" | "return";
  isSubmitDisabled?: boolean;
  isSubmitLoading?: boolean;
  /** When true, the host keeps the text after submit instead of clearing it. */
  preserveTextOnSubmit?: boolean;
  attachments: ComposerAttachment[];
  cwd: string;
  /** Builds attachment menu items lazily when the menu opens. */
  getAttachmentMenuItems: () => AttachmentMenuItem[];
  onAttachButtonRef?: (node: View | null) => void;
  onAddImages?: (images: ImageAttachment[]) => void;
  onPasteFiles?: (files: File[]) => void;
  onPasteImages?: (files: readonly NativePastedFile[]) => void;
  client: DaemonClient | null;
  /** Whether dictation is allowed by host config (false only when explicitly disabled). */
  isReadyForDictation?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  autoFocusKey?: string;
  disabled?: boolean;
  /** Content to render on the left side of the composer toolbar (e.g., AgentControls) */
  leftContent?: React.ReactNode;
  /** Content to render on the right side before the voice button (e.g., context window meter) */
  beforeVoiceContent?: React.ReactNode;
  /** The realtime voice mode button, which takes the trailing disc while there is nothing to send. */
  voiceModeContent?: React.ReactNode;
  /** Primary action to render when the agent is active and the composer has no sendable content. */
  activeActionContent?: React.ReactNode;
  voiceServerId?: string;
  voiceAgentId?: string;
  /** When true and there's sendable content, calls onQueue instead of onSubmit */
  isAgentRunning?: boolean;
  /** Controls what the default send action (Enter, send button, dictation) does when the agent is
   *  running. "interrupt" and "steer" send immediately, "queue" queues. Required so the default
   *  lives only in DEFAULT_CLIENT_SETTINGS. */
  defaultSendBehavior: "interrupt" | "steer" | "queue";
  sendShortcut: SendShortcut;
  muteAudioWhileDictating: boolean;
  /** Callback for queue button when agent is running */
  onQueue?: (payload: MessagePayload) => void;
  /** Optional handler used when submit button is in loading state. */
  onSubmitLoadingPress?: () => void;
  /** Intercept key press events before default handling. Return true to prevent default. */
  onKeyPress?: (event: ComposerKeyPressEvent) => boolean;
  /** Reports selection updates from user input and programmatic replacements. */
  onSelectionChange?: (selection: { start: number; end: number }) => void;
  onFocusChange?: (focused: boolean) => void;
  onHeightChange?: (height: number) => void;
  /** Extra styles merged onto the input wrapper (e.g. elevated background). */
  inputWrapperStyle?: import("react-native").ViewStyle;
  /** Content rendered inside the bordered input surface, above the text input (e.g. attachment pills). */
  attachmentSlot?: React.ReactNode;
  /** What this composer is for. See `@/composer/input-mode` for what each mode implies. */
  inputMode?: ComposerInputMode;
  /** Renders `value` as static text on the same surface, for content there is nothing to type into. */
  readOnly?: boolean;
  /** Command issued when application state must replace native-owned text. */
  textReplacement: TextReplacement;
  /** Replaces the submit icon with this label, still inside the composer's own toolbar row. */
  submitLabel?: string;
  /** What shows as file, command and skill pills. Omit to show the prompt as plain text. */
  prompt?: PromptLanguage;
}

export interface MessageInputRef {
  focus: () => void;
  blur: () => void;
  isFocused: () => boolean;
  getText: () => string;
  getInputSnapshot: () => ComposerInputSnapshot;
  replaceText: (text: string, selection?: PromptSelection, options?: PromptReplaceOptions) => void;
  /** Clamped to the text the input holds. */
  setSelection: (selection: PromptSelection) => void;
  runKeyboardAction: (action: MessageInputKeyboardActionKind) => boolean;
}

const DEFAULT_MAX_INPUT_HEIGHT = 160;
const MAX_INPUT_VIEWPORT_RATIO = 0.5;
const MIN_INPUT_HEIGHT = composerMinInputHeight;
function glyphColorMapping(glyph: ToolbarGlyph, hovered: boolean) {
  return toolbarGlyphTone(glyph, hovered) === "foreground"
    ? iconForegroundMapping
    : iconForegroundMutedMapping;
}

function AttachButtonIcon({
  hovered,
  onAttachButtonRef,
  glyph,
}: {
  hovered: boolean;
  onAttachButtonRef: ((node: View | null) => void) | undefined;
  glyph: ToolbarGlyph;
}) {
  return (
    <View ref={onAttachButtonRef} collapsable={false} style={styles.attachButtonAnchor}>
      <ThemedPlus
        size={glyph.size}
        strokeWidth={glyph.strokeWidth}
        uniProps={glyphColorMapping(glyph, hovered)}
      />
    </View>
  );
}

function AttachmentMenuList({ getItems }: { getItems: () => AttachmentMenuItem[] }) {
  const resolvedItems = getItems();
  return (
    <>
      {resolvedItems.map((item) => (
        <DropdownMenuItem
          key={item.id}
          testID={`message-input-attachment-menu-item-${item.id}`}
          disabled={item.disabled}
          onSelect={item.onSelect}
          leading={item.icon ?? null}
        >
          {item.label}
        </DropdownMenuItem>
      ))}
    </>
  );
}

const AttachmentDropdown = memo(function AttachmentDropdown({
  visible,
  isConnected,
  disabled,
  attachButtonStyle,
  renderAttachButtonIcon,
  getAttachmentMenuItems,
  addAttachmentLabel,
}: {
  visible: boolean;
  isConnected: boolean;
  disabled: boolean;
  attachButtonStyle: React.ComponentProps<typeof DropdownMenuTrigger>["style"];
  renderAttachButtonIcon: (input: { hovered?: boolean }) => React.ReactElement;
  getAttachmentMenuItems: () => AttachmentMenuItem[];
  addAttachmentLabel: string;
}) {
  const isButtonDisabled = !isConnected || disabled;
  if (!visible) return null;
  return (
    <DropdownMenu compactMode="sheet">
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger
            disabled={isButtonDisabled}
            accessibilityLabel={addAttachmentLabel}
            accessibilityRole="button"
            testID="message-input-attach-button"
            style={attachButtonStyle}
          >
            {renderAttachButtonIcon}
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" align="center" offset={8}>
          <Text style={styles.tooltipText}>{addAttachmentLabel}</Text>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        side="top"
        align="start"
        offset={8}
        minWidth={220}
        testID="message-input-attachment-menu"
        sheetTitle={addAttachmentLabel}
      >
        <AttachmentMenuList getItems={getAttachmentMenuItems} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

function VoiceButtonIcon({
  hovered,
  isDictating,
  isMutedRealtime,
  glyph,
  discGlyphSize,
}: {
  hovered: boolean;
  isDictating: boolean;
  isMutedRealtime: boolean;
  glyph: ToolbarGlyph;
  discGlyphSize: number;
}) {
  if (isDictating) {
    return (
      <View style={styles.voiceButtonRecordingDisc}>
        <Square size={discGlyphSize} color="white" fill="white" />
      </View>
    );
  }
  const colorMapping = glyphColorMapping(glyph, hovered);
  const Icon = isMutedRealtime ? ThemedMicOff : ThemedMic;
  return <Icon size={glyph.size} strokeWidth={glyph.strokeWidth} uniProps={colorMapping} />;
}

type ShortcutChord = NonNullable<React.ComponentProps<typeof Shortcut>["chord"]>;

function VoiceTooltipBody({
  voiceTooltipText,
  shortcut,
}: {
  voiceTooltipText: string;
  shortcut: ShortcutChord | null | undefined;
}) {
  return (
    <View style={styles.tooltipRow}>
      <Text style={styles.tooltipText}>{voiceTooltipText}</Text>
      {shortcut ? <Shortcut chord={shortcut} /> : null}
    </View>
  );
}

function SendTooltipBody({
  label,
  sendKeys,
}: {
  label: string;
  sendKeys: ShortcutChord | null | undefined;
}) {
  return (
    <View style={styles.tooltipRow}>
      <Text style={styles.tooltipText}>{label}</Text>
      {sendKeys ? <Shortcut chord={sendKeys} /> : null}
    </View>
  );
}

function SendButtonContent({
  isSubmitLoading,
  submitIcon,
  submitLabel,
  glyph,
}: {
  isSubmitLoading: boolean;
  submitIcon: "arrow" | "return";
  submitLabel: string | undefined;
  glyph: ToolbarGlyph;
}) {
  if (isSubmitLoading) {
    return <ThemedLoadingSpinner size="small" uniProps={iconAccentForegroundMapping} />;
  }
  if (submitLabel) {
    return <Text style={styles.sendButtonLabel}>{submitLabel}</Text>;
  }
  if (submitIcon === "return") {
    return (
      <ThemedCornerDownLeft
        size={glyph.size}
        strokeWidth={glyph.strokeWidth}
        uniProps={iconAccentForegroundMapping}
      />
    );
  }
  return (
    <ThemedArrowUp
      size={glyph.size}
      strokeWidth={glyph.strokeWidth}
      uniProps={iconAccentForegroundMapping}
    />
  );
}

interface DesktopKeyPressContext {
  onKeyPressCallback: ((event: ComposerKeyPressEvent) => boolean) | undefined;
  submitOnEnter: boolean;
  sendShortcut: SendShortcut;
  isAgentRunning: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  isSubmitDisabled: boolean;
  isSubmitLoading: boolean;
  disabled: boolean;
  handleAlternateSendAction: () => void;
  handleDefaultSendAction: () => void;
}

function handleDesktopKeyPressImpl(event: PromptKeyEvent, ctx: DesktopKeyPressContext): void {
  const { shiftKey, metaKey, ctrlKey, altKey } = event;

  if (ctx.onKeyPressCallback) {
    const handled = ctx.onKeyPressCallback({
      key: event.key,
      hasModifier: shiftKey || metaKey || ctrlKey || altKey,
      preventDefault: () => event.preventDefault(),
      input: event.snapshot,
    });
    if (handled) return;
  }

  if (event.key !== "Enter") return;

  const action = resolveMessageInputEnterAction({
    submitOnEnter: ctx.submitOnEnter,
    sendShortcut: ctx.sendShortcut,
    shiftKey,
    metaKey,
    ctrlKey,
    isAgentRunning: ctx.isAgentRunning,
    onQueue: ctx.onQueue,
  });
  if (action === null) return;

  if (ctx.isSubmitDisabled || ctx.isSubmitLoading || ctx.disabled) return;
  event.preventDefault();
  if (action === "alternate-send") {
    ctx.handleAlternateSendAction();
    return;
  }
  ctx.handleDefaultSendAction();
}

interface ComposerPasteArgs {
  documentKey: string;
  isConnected: boolean;
  isSubmitLoading: boolean;
  disabled: boolean;
  isDictating: boolean;
  isRealtimeVoiceForCurrentAgent: boolean;
  onAddImages: ((images: ImageAttachment[]) => void) | undefined;
  onPasteFiles: ((files: File[]) => void) | undefined;
  onPasteImages: ((files: readonly NativePastedFile[]) => void) | undefined;
}

function splitPastedFiles(files: PromptPaste["files"]): {
  blobs: File[];
  localFiles: NativePastedFile[];
} {
  const blobs: File[] = [];
  const localFiles: NativePastedFile[] = [];
  for (const pasted of files) {
    if (pasted.kind === "blob") blobs.push(pasted.file);
    else localFiles.push(pasted);
  }
  return { blobs, localFiles };
}

/**
 * Turns pasted images and files into attachments and linked HTML into Markdown. Returns the text
 * the editor inserts, or null when the paste became attachments.
 */
function useComposerPaste(args: ComposerPasteArgs): (paste: PromptPaste) => string | null {
  const {
    documentKey,
    isConnected,
    isSubmitLoading,
    disabled,
    isDictating,
    isRealtimeVoiceForCurrentAgent,
    onAddImages,
    onPasteFiles,
    onPasteImages,
  } = args;
  // Images are read asynchronously. A change to the composer's state or draft owner while they are
  // read, or unmounting, starts a new generation and drops the pending result.
  const pasteGenerationRef = useRef(0);
  useEffect(
    () => () => {
      pasteGenerationRef.current += 1;
    },
    [disabled, documentKey, isConnected, isDictating, isRealtimeVoiceForCurrentAgent, onAddImages],
  );

  return useCallback(
    (paste: PromptPaste): string | null => {
      const { blobs, localFiles } = splitPastedFiles(paste.files);
      // The platform reads local files itself, so they arrive whatever the composer's state.
      if (localFiles.length > 0) onPasteImages?.(localFiles);

      if (disabled || isDictating || isRealtimeVoiceForCurrentAgent) return paste.text;

      const imageFiles = collectImageFiles(blobs);
      const otherFiles = blobs.filter((file) => !isRasterImageFile(file));
      const canPasteFiles =
        isConnected && !isSubmitLoading && onPasteFiles !== undefined && !getIsElectron();
      const didPasteFiles = canPasteFiles && otherFiles.length > 0;
      if (didPasteFiles) onPasteFiles(otherFiles);

      if (imageFiles.length === 0) {
        if (didPasteFiles) return null;
        return convertLinkedPasteToMarkdown(paste.html, paste.text) ?? paste.text;
      }
      if (!isConnected || !onAddImages) return didPasteFiles ? null : paste.text;

      const generation = pasteGenerationRef.current;
      void filesToImageAttachments(imageFiles)
        .then((pastedAttachments) => {
          if (generation !== pasteGenerationRef.current || pastedAttachments.length === 0) return;
          onAddImages(pastedAttachments);
          return;
        })
        .catch((error) => {
          console.error("[MessageInput] Failed to process pasted images:", error);
        });
      // Content copied with both text and an image keeps both. Other files handed to the
      // composer consume the paste, so their text stays out of the draft.
      return didPasteFiles ? null : paste.text || null;
    },
    [
      disabled,
      isConnected,
      isDictating,
      isRealtimeVoiceForCurrentAgent,
      isSubmitLoading,
      onAddImages,
      onPasteFiles,
      onPasteImages,
    ],
  );
}

function useAutoFocusOnWebEffect(
  textInputRef: React.MutableRefObject<PromptEditorHandle | null>,
  autoFocus: boolean,
  autoFocusKey: string | undefined,
): void {
  useEffect(() => {
    if (!isWeb || !autoFocus) return;
    return focusWithRetries({
      focus: () => textInputRef.current?.focus(),
      isFocused: () => textInputRef.current?.isFocused() ?? false,
      deferInitialAttempt: true,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus, autoFocusKey]);
}

function MessageInputAutoFocus({
  enabled,
  autoFocusKey,
  textInputRef,
}: {
  enabled: boolean;
  autoFocusKey: string | undefined;
  textInputRef: React.MutableRefObject<PromptEditorHandle | null>;
}) {
  const { isPaneFocused } = useComposerKeyboardScope();
  useAutoFocusOnWebEffect(textInputRef, enabled && isPaneFocused, autoFocusKey);
  return null;
}

function MessageInputOverlay({
  showDictationOverlay,
  showRealtimeOverlay,
  voice,
  dictationVolume,
  dictationDuration,
  isDictating,
  isDictationProcessing,
  dictationStatus,
  dictationError,
  onCancelRecording,
  onAcceptRecording,
  onAcceptAndSendRecording,
  onRetryFailedRecording,
  onDiscardFailedRecording,
  onRealtimeVoiceStop,
}: {
  showDictationOverlay: boolean;
  showRealtimeOverlay: boolean;
  voice:
    | {
        isMuted: boolean;
        isVoiceSwitching: boolean;
        toggleMute: () => void;
      }
    | null
    | undefined;
  dictationVolume: number;
  dictationDuration: number;
  isDictating: boolean;
  isDictationProcessing: boolean;
  dictationStatus: React.ComponentProps<typeof DictationOverlay>["status"];
  dictationError: string | null;
  onCancelRecording: () => Promise<void>;
  onAcceptRecording: () => Promise<void>;
  onAcceptAndSendRecording: () => Promise<void>;
  onRetryFailedRecording: () => void;
  onDiscardFailedRecording: () => void;
  onRealtimeVoiceStop: () => void;
}) {
  if (showDictationOverlay) {
    const awaitsAcknowledgement = awaitsDictationDecision(dictationStatus);
    return (
      <DictationOverlay
        volume={dictationVolume}
        duration={dictationDuration}
        isRecording={isDictating}
        isProcessing={isDictationProcessing}
        status={dictationStatus}
        errorText={dictationStatus.kind === "failed" ? (dictationError ?? undefined) : undefined}
        onCancel={onCancelRecording}
        onAccept={onAcceptRecording}
        onAcceptAndSend={onAcceptAndSendRecording}
        onRetry={awaitsAcknowledgement ? onRetryFailedRecording : undefined}
        onDiscard={awaitsAcknowledgement ? onDiscardFailedRecording : undefined}
      />
    );
  }
  if (showRealtimeOverlay && voice) {
    return (
      <RealtimeVoiceOverlay
        isMuted={voice.isMuted}
        isSwitching={voice.isVoiceSwitching}
        onToggleMute={voice.toggleMute}
        onStop={onRealtimeVoiceStop}
      />
    );
  }
  return null;
}

const uiPromptAppearance = (theme: Theme): { appearance: PromptEditorAppearance } => ({
  appearance: promptAppearance(theme, theme.fontFamily.ui),
});
const monoPromptAppearance = (theme: Theme): { appearance: PromptEditorAppearance } => ({
  appearance: promptAppearance(theme, theme.fontFamily.mono),
});

function promptAppearance(theme: Theme, fontFamily: string): PromptEditorAppearance {
  return {
    fontFamily,
    fontSize: theme.fontSize.content,
    lineHeight: composerLineHeight(theme),
    textColor: theme.colors.foreground,
    placeholderColor: theme.colors.foregroundExtraMuted,
    caretColor: theme.colors.foreground,
    selectionColor: theme.colors.terminal.selectionBackground,
  };
}

const ThemedPromptEditor = withUnistyles(PromptEditor);

// The band the fullscreen glyph sits in is the editor's own trailing inset, so a tap anywhere in
// it (under the glyph, or where the glyph would be) is a tap on the editor: it focuses, shows the
// keyboard, and places the caret. Reserved whether or not the glyph shows, so text never reflows
// when it appears.
const FULLSCREEN_GLYPH_INSET = 36;

interface ComposerTextSurfaceProps {
  /** Changing it reloads `value` into the editor with a fresh undo history. */
  resetKey: string;
  /** Changing it shows `value` as another draft's document. */
  documentKey: string;
  readOnly: boolean;
  value: string;
  editorRef: React.Ref<PromptEditorHandle>;
  monospace: boolean;
  minHeight: number;
  maxHeight: number;
  readOnlyTextStyle: React.ComponentProps<typeof Text>["style"];
  placeholder: string;
  accessibilityLabel: string;
  onChangeText: (text: string) => void;
  onFocus: () => void;
  onBlur: () => void;
  editable: boolean;
  reserveEnter: boolean;
  onKeyPress: ((event: PromptKeyEvent) => void) | undefined;
  onSelectionChange: (selection: PromptSelection) => void;
  onPaste: (paste: PromptPaste) => string | null;
  onPasteError: (message: string) => void;
  fullscreen: boolean;
  compact: boolean;
  onRenderedLinesChange: (lines: number) => void;
  focusHintVisible: boolean;
  focusInputKeys: ShortcutChord | null | undefined;
  focusHintLabel: string;
  prompt: PromptLanguage | undefined;
}

/**
 * The composer's content: an editable input, or static text when there is
 * nothing to type. Both sit in the same bordered surface, so read-only is a
 * state of this composer rather than a second one.
 */
function ComposerTextSurface(props: ComposerTextSurfaceProps): React.ReactElement {
  const { isActiveComposer } = useComposerKeyboardScope();
  const { focusHintLabel, focusHintVisible, focusInputKeys } = props;
  const [focusHintLayout, setFocusHintLayout] = useState<{ label: string; width: number }>();
  const handleFocusHintLayout = useCallback(
    (event: LayoutChangeEvent) => {
      setFocusHintLayout({ label: focusHintLabel, width: event.nativeEvent.layout.width });
    },
    [focusHintLabel],
  );
  const shouldShowFocusHint =
    isActiveComposer &&
    focusHintVisible &&
    Boolean(focusInputKeys) &&
    focusHintLabel.trim().length > 0;
  const focusHintWidth =
    shouldShowFocusHint && focusHintLayout?.label === focusHintLabel
      ? focusHintLayout.width
      : undefined;
  // Make room for the hint in the same render that reveals it.
  const trailingInset =
    focusHintWidth ?? (props.compact && !props.fullscreen ? FULLSCREEN_GLYPH_INSET : 0);
  if (props.readOnly) {
    return (
      <View style={styles.textInputScrollWrapper}>
        <Text style={props.readOnlyTextStyle} testID="composer-readonly-content">
          {props.value}
        </Text>
      </View>
    );
  }
  return (
    <View style={[styles.textInputScrollWrapper, props.fullscreen && styles.fullscreenTextSurface]}>
      <ThemedPromptEditor
        ref={props.editorRef}
        uniProps={props.monospace ? monoPromptAppearance : uiPromptAppearance}
        initialText={props.value}
        resetKey={props.resetKey}
        documentKey={props.documentKey}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel}
        editable={props.editable}
        autoFocus={false}
        minHeight={props.minHeight}
        maxHeight={props.maxHeight}
        fullscreen={props.fullscreen}
        trailingInset={trailingInset}
        reserveEnter={props.reserveEnter}
        onChangeText={props.onChangeText}
        onSelectionChange={props.onSelectionChange}
        onKeyPress={props.onKeyPress}
        onPaste={props.onPaste}
        onPasteError={props.onPasteError}
        onFocus={props.onFocus}
        onBlur={props.onBlur}
        onRenderedLinesChange={props.compact ? props.onRenderedLinesChange : undefined}
        prompt={props.prompt}
      />
      {shouldShowFocusHint ? (
        <Text
          key={focusHintLabel}
          style={[styles.focusHintText, focusHintWidth === undefined && styles.unmeasuredFocusHint]}
          pointerEvents="none"
          onLayout={handleFocusHintLayout}
        >
          {focusHintLabel}
        </Text>
      ) : null}
    </View>
  );
}

const VoiceButtonTooltip = memo(function VoiceButtonTooltip({
  visible,
  onVoicePress,
  isDictationStartEnabled,
  voiceButtonAccessibilityLabel,
  voiceButtonStyle,
  renderVoiceButtonIcon,
  voiceTooltipText,
  isRealtimeVoiceForCurrentAgent,
  voiceMuteToggleKeys,
  dictationToggleKeys,
}: {
  visible: boolean;
  onVoicePress: () => void;
  isDictationStartEnabled: boolean;
  voiceButtonAccessibilityLabel: string;
  voiceButtonStyle: React.ComponentProps<typeof TooltipTrigger>["style"];
  renderVoiceButtonIcon: (input: { hovered?: boolean }) => React.ReactElement;
  voiceTooltipText: string;
  isRealtimeVoiceForCurrentAgent: boolean;
  voiceMuteToggleKeys: ShortcutChord | null | undefined;
  dictationToggleKeys: ShortcutChord | null | undefined;
}) {
  const shortcut = isRealtimeVoiceForCurrentAgent ? voiceMuteToggleKeys : dictationToggleKeys;
  if (!visible) return null;
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        onPress={onVoicePress}
        disabled={!isDictationStartEnabled}
        accessibilityRole="button"
        accessibilityLabel={voiceButtonAccessibilityLabel}
        style={voiceButtonStyle}
      >
        {renderVoiceButtonIcon}
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <VoiceTooltipBody voiceTooltipText={voiceTooltipText} shortcut={shortcut} />
      </TooltipContent>
    </Tooltip>
  );
});

function SendButtonTooltip({
  shouldShow,
  canPressLoadingButton,
  onSubmitLoadingPress,
  onDefaultSendAction,
  onLongPressSend,
  isSendButtonDisabled,
  submitAccessibilityLabel,
  submitAccessibilityHint,
  sendButtonCombinedStyle,
  isSubmitLoading,
  submitIcon,
  submitLabel,
  submitButtonTestID,
  glyph,
  sendKeys,
  sendTooltipLabel,
}: {
  shouldShow: boolean;
  canPressLoadingButton: boolean;
  onSubmitLoadingPress: (() => void) | undefined;
  onDefaultSendAction: () => void;
  onLongPressSend: () => void;
  isSendButtonDisabled: boolean;
  submitAccessibilityLabel: string;
  submitAccessibilityHint: string | undefined;
  sendButtonCombinedStyle: React.ComponentProps<typeof TooltipTrigger>["style"];
  isSubmitLoading: boolean;
  submitIcon: "arrow" | "return";
  submitLabel: string | undefined;
  submitButtonTestID: string | undefined;
  glyph: ToolbarGlyph;
  sendKeys: ShortcutChord | null | undefined;
  sendTooltipLabel: string;
}) {
  if (!shouldShow) return null;
  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        onPress={canPressLoadingButton ? onSubmitLoadingPress : onDefaultSendAction}
        onLongPress={canPressLoadingButton ? undefined : onLongPressSend}
        disabled={isSendButtonDisabled}
        accessibilityLabel={submitAccessibilityLabel}
        accessibilityHint={submitAccessibilityHint}
        accessibilityRole="button"
        testID={submitButtonTestID}
        style={sendButtonCombinedStyle}
      >
        <View style={submitLabel ? styles.sendButtonDiscLabeled : styles.sendButtonDisc}>
          <SendButtonContent
            isSubmitLoading={isSubmitLoading}
            submitIcon={submitIcon}
            submitLabel={submitLabel}
            glyph={glyph}
          />
        </View>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <SendTooltipBody label={sendTooltipLabel} sendKeys={sendKeys} />
      </TooltipContent>
    </Tooltip>
  );
}

type PrimaryActionKind = "send" | "active" | "voiceMode" | "none";

function hasSendableComposerContent(input: {
  hasText: boolean;
  attachments: readonly ComposerAttachment[];
  hasExternalContent: boolean;
}): boolean {
  return input.hasText || input.attachments.length > 0 || input.hasExternalContent;
}

function resolvePrimaryActionKind(input: {
  hasSendableContent: boolean;
  allowEmptySubmit: boolean;
  isAgentRunning: boolean;
  isSubmitLoading: boolean;
  offersVoiceMode: boolean;
}): PrimaryActionKind {
  if (input.hasSendableContent || input.allowEmptySubmit) return "send";
  if (input.isAgentRunning) return "active";
  if (input.isSubmitLoading) return "send";
  return input.offersVoiceMode ? "voiceMode" : "none";
}

function resolvePrimaryActionSlotContent(
  kind: PrimaryActionKind,
  activeActionContent: React.ReactNode,
  voiceModeContent: React.ReactNode,
): React.ReactNode {
  if (kind === "active") return activeActionContent;
  if (kind === "voiceMode") return voiceModeContent;
  return null;
}

const PrimaryAction = memo(function PrimaryAction({
  isSend,
  slotContent,
  ...sendButtonProps
}: {
  isSend: boolean;
  slotContent: React.ReactNode;
} & React.ComponentProps<typeof SendButtonTooltip>) {
  if (isSend) return <SendButtonTooltip {...sendButtonProps} />;
  return slotContent;
});
interface ToggleRealtimeVoiceContext {
  voice:
    | {
        isVoiceSwitching: boolean;
        isVoiceModeForAgent: (serverId: string, agentId: string) => boolean;
        startVoice: (serverId: string, agentId: string) => Promise<unknown>;
      }
    | null
    | undefined;
  voiceServerId: string | undefined;
  voiceAgentId: string | undefined;
  isConnected: boolean;
  disabled: boolean;
  isAgentRunning: boolean;
  handleStopRealtimeVoice: () => Promise<unknown> | void;
  toast: { error: (msg: string) => void };
  interruptBeforeVoiceMessage: string;
  exitFullscreen: () => void;
}

function toggleRealtimeVoiceImpl(ctx: ToggleRealtimeVoiceContext): void {
  if (!ctx.voice || !ctx.voiceServerId || !ctx.voiceAgentId || !ctx.isConnected || ctx.disabled) {
    return;
  }
  if (ctx.voice.isVoiceSwitching) return;
  if (ctx.voice.isVoiceModeForAgent(ctx.voiceServerId, ctx.voiceAgentId)) {
    void ctx.handleStopRealtimeVoice();
    return;
  }
  if (ctx.isAgentRunning) {
    ctx.toast.error(ctx.interruptBeforeVoiceMessage);
    return;
  }
  ctx.exitFullscreen();
  void ctx.voice.startVoice(ctx.voiceServerId, ctx.voiceAgentId).catch((error) => {
    console.error("[MessageInput] Failed to start realtime voice", error);
    const message = extractErrorMessage(error);
    if (message && message.trim().length > 0) {
      ctx.toast.error(message);
    }
  });
}

interface StartDictationContext {
  dictationUnavailableMessage: string | null | undefined;
  canStartDictation: () => boolean;
  toast: { error: (msg: string) => void };
  startDictation: () => Promise<void>;
  exitFullscreen: () => void;
}

async function startDictationIfAvailableImpl(ctx: StartDictationContext): Promise<void> {
  if (ctx.dictationUnavailableMessage) {
    ctx.toast.error(ctx.dictationUnavailableMessage);
    return;
  }
  if (!ctx.canStartDictation()) {
    return;
  }
  ctx.exitFullscreen();
  await ctx.startDictation();
}

interface VoicePressContext {
  isRealtimeVoiceForCurrentAgent: boolean;
  voice: { toggleMute: () => void } | null | undefined;
  isDictating: boolean;
  cancelDictation: () => Promise<void> | void;
  startDictationIfAvailable: () => Promise<void>;
}

async function handleVoicePressImpl(ctx: VoicePressContext): Promise<void> {
  if (ctx.isRealtimeVoiceForCurrentAgent && ctx.voice) {
    ctx.voice.toggleMute();
    return;
  }
  if (ctx.isDictating) {
    await ctx.cancelDictation();
    return;
  }
  await ctx.startDictationIfAvailable();
}

interface SendMessageContext {
  value: string;
  attachments: ComposerAttachment[];
  hasExternalContent: boolean;
  allowEmptySubmit: boolean;
  cwd: string;
  isAgentRunning: boolean;
  onSubmit: (payload: MessagePayload) => void;
  exitFullscreen: () => void;
}

function sendMessageImpl(ctx: SendMessageContext): void {
  const trimmed = ctx.value.trim();
  if (
    !trimmed &&
    ctx.attachments.length === 0 &&
    !ctx.hasExternalContent &&
    !ctx.allowEmptySubmit
  ) {
    return;
  }
  ctx.exitFullscreen();
  ctx.onSubmit({
    text: trimmed,
    attachments: ctx.attachments,
    cwd: ctx.cwd,
    forceSend: ctx.isAgentRunning || undefined,
  });
}

interface QueueMessageContext {
  value: string;
  attachments: ComposerAttachment[];
  cwd: string;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  replaceText: (text: string) => void;
  exitFullscreen: () => void;
}

function queueMessageImpl(ctx: QueueMessageContext): void {
  if (!ctx.onQueue) return;
  const trimmed = ctx.value.trim();
  if (!trimmed && ctx.attachments.length === 0) return;
  ctx.exitFullscreen();
  ctx.onQueue({ text: trimmed, attachments: ctx.attachments, cwd: ctx.cwd });
  ctx.replaceText("");
}

function computeIsRealtimeVoiceForAgent(
  voice: { isVoiceModeForAgent: (serverId: string, agentId: string) => boolean } | null | undefined,
  voiceServerId: string | undefined,
  voiceAgentId: string | undefined,
): boolean {
  if (!voice || !voiceServerId || !voiceAgentId) return false;
  return voice.isVoiceModeForAgent(voiceServerId, voiceAgentId);
}

function computeShouldShowDictationOverlay(
  isDictating: boolean,
  isDictationProcessing: boolean,
  dictationStatus: React.ComponentProps<typeof DictationOverlay>["status"],
): boolean {
  return isDictating || isDictationProcessing || awaitsDictationDecision(dictationStatus);
}

function computeIsDictationStartEnabled(
  isReadyForDictation: boolean | undefined,
  disabled: boolean,
): boolean {
  return isReadyForDictation !== false && !disabled;
}

function resolveMaxInputHeight(windowHeight: number, compact: boolean): number {
  if (compact) return DEFAULT_MAX_INPUT_HEIGHT;
  if (!Number.isFinite(windowHeight) || windowHeight <= 0) return DEFAULT_MAX_INPUT_HEIGHT;
  return Math.max(DEFAULT_MAX_INPUT_HEIGHT, Math.floor(windowHeight * MAX_INPUT_VIEWPORT_RATIO));
}

interface SendButtonStateInput {
  disabled: boolean;
  isSubmitDisabled: boolean;
  isSubmitLoading: boolean;
  onSubmitLoadingPress: (() => void) | undefined;
  defaultSendBehavior: "interrupt" | "steer" | "queue";
  isAgentRunning: boolean;
}

interface SendButtonStateOutput {
  canPressLoadingButton: boolean;
  isSendButtonDisabled: boolean;
  defaultActionQueues: boolean;
}

function computeSendButtonState(input: SendButtonStateInput): SendButtonStateOutput {
  const canPressLoadingButton =
    input.isSubmitLoading && typeof input.onSubmitLoadingPress === "function";
  const isSendButtonDisabled =
    input.disabled || (!canPressLoadingButton && (input.isSubmitDisabled || input.isSubmitLoading));
  const defaultActionQueues = input.defaultSendBehavior === "queue" && input.isAgentRunning;
  return { canPressLoadingButton, isSendButtonDisabled, defaultActionQueues };
}

interface ResolvedMessageInputProps {
  value: string;
  onChangeText: (text: string) => void;
  onSubmit: (payload: MessagePayload) => void;
  hasExternalContent: boolean;
  allowEmptySubmit: boolean;
  submitButtonAccessibilityLabel: string | undefined;
  submitButtonTestID: string | undefined;
  submitIcon: "arrow" | "return";
  isSubmitDisabled: boolean;
  isSubmitLoading: boolean;
  preserveTextOnSubmit: boolean;
  attachments: ComposerAttachment[];
  cwd: string;
  getAttachmentMenuItems: () => AttachmentMenuItem[];
  onAttachButtonRef: ((node: View | null) => void) | undefined;
  onAddImages: ((images: ImageAttachment[]) => void) | undefined;
  onPasteFiles: ((files: File[]) => void) | undefined;
  onPasteImages: ((files: readonly NativePastedFile[]) => void) | undefined;
  client: DaemonClient | null;
  isReadyForDictation: boolean | undefined;
  placeholder: string | undefined;
  autoFocus: boolean;
  autoFocusKey: string | undefined;
  disabled: boolean;
  leftContent: React.ReactNode;
  beforeVoiceContent: React.ReactNode;
  voiceModeContent: React.ReactNode;
  activeActionContent: React.ReactNode;
  voiceServerId: string | undefined;
  voiceAgentId: string | undefined;
  isAgentRunning: boolean;
  defaultSendBehavior: "interrupt" | "steer" | "queue";
  sendShortcut: SendShortcut;
  muteAudioWhileDictating: boolean;
  onQueue: ((payload: MessagePayload) => void) | undefined;
  onSubmitLoadingPress: (() => void) | undefined;
  onKeyPressCallback: ((event: ComposerKeyPressEvent) => boolean) | undefined;
  onSelectionChangeCallback: ((selection: { start: number; end: number }) => void) | undefined;
  onFocusChange: ((focused: boolean) => void) | undefined;
  onHeightChange: ((height: number) => void) | undefined;
  inputWrapperStyle: import("react-native").ViewStyle | undefined;
  attachmentSlot: React.ReactNode;
  inputMode: ComposerInputMode;
  readOnly: boolean;
  textReplacement: TextReplacement;
  submitLabel: string | undefined;
  prompt: PromptLanguage | undefined;
}

function resolveMessageInputProps(props: MessageInputProps): ResolvedMessageInputProps {
  return {
    value: props.value,
    onChangeText: props.onChangeText,
    onSubmit: props.onSubmit,
    hasExternalContent: props.hasExternalContent ?? false,
    allowEmptySubmit: props.allowEmptySubmit ?? false,
    submitButtonAccessibilityLabel: props.submitButtonAccessibilityLabel,
    submitButtonTestID: props.submitButtonTestID,
    submitIcon: props.submitIcon ?? "arrow",
    isSubmitDisabled: props.isSubmitDisabled ?? false,
    isSubmitLoading: props.isSubmitLoading ?? false,
    preserveTextOnSubmit: props.preserveTextOnSubmit ?? false,
    attachments: props.attachments,
    cwd: props.cwd,
    getAttachmentMenuItems: props.getAttachmentMenuItems,
    onAttachButtonRef: props.onAttachButtonRef,
    onAddImages: props.onAddImages,
    onPasteFiles: props.onPasteFiles,
    onPasteImages: props.onPasteImages,
    client: props.client,
    isReadyForDictation: props.isReadyForDictation,
    placeholder: props.placeholder,
    autoFocus: props.autoFocus ?? false,
    autoFocusKey: props.autoFocusKey,
    disabled: props.disabled ?? false,
    leftContent: props.leftContent,
    beforeVoiceContent: props.beforeVoiceContent,
    voiceModeContent: props.voiceModeContent,
    activeActionContent: props.activeActionContent,
    voiceServerId: props.voiceServerId,
    voiceAgentId: props.voiceAgentId,
    isAgentRunning: props.isAgentRunning ?? false,
    defaultSendBehavior: props.defaultSendBehavior,
    sendShortcut: props.sendShortcut,
    muteAudioWhileDictating: props.muteAudioWhileDictating,
    onQueue: props.onQueue,
    onSubmitLoadingPress: props.onSubmitLoadingPress,
    onKeyPressCallback: props.onKeyPress,
    onSelectionChangeCallback: props.onSelectionChange,
    onFocusChange: props.onFocusChange,
    onHeightChange: props.onHeightChange,
    inputWrapperStyle: props.inputWrapperStyle,
    attachmentSlot: props.attachmentSlot,
    inputMode: props.inputMode ?? "chat",
    readOnly: props.readOnly ?? false,
    textReplacement: props.textReplacement,
    submitLabel: props.submitLabel,
    prompt: props.prompt,
  };
}

function extractErrorMessage(error: unknown): string | null {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return null;
}

/**
 * Send that stands in for the trailing disc, in fullscreen or while there is nothing to send, is
 * disabled until there is content.
 */
function resolvePresentationSendDisabled(input: {
  standsIn: boolean;
  disabled: boolean;
  hasText: boolean;
  attachments: ComposerAttachment[];
  hasExternalContent: boolean;
  allowEmpty: boolean;
}): boolean {
  return (
    input.disabled || (input.standsIn && !input.allowEmpty && !hasSendableComposerContent(input))
  );
}

function shouldShowFullscreenControl(
  compact: boolean,
  readOnly: boolean,
  overlayVisible: boolean,
  renderedLines: number,
) {
  return compact && !readOnly && !overlayVisible && renderedLines > 2;
}

function useSessionFocusState(
  session: ComposerEditingSession,
): [boolean, (focused: boolean) => void] {
  const [state, setState] = useState(() => ({ session, focused: false }));
  if (state.session !== session) {
    setState({ session, focused: false });
  }
  const setFocused = useCallback(
    (focused: boolean) => {
      setState((current) => {
        if (current.session !== session || current.focused === focused) return current;
        return { session, focused };
      });
    },
    [session],
  );
  return [state.session === session ? state.focused : false, setFocused];
}

export const MessageInput = forwardRef<MessageInputRef, MessageInputProps>(
  function MessageInput(props, ref) {
    const {
      value,
      onChangeText,
      onSubmit,
      hasExternalContent,
      allowEmptySubmit,
      submitButtonAccessibilityLabel,
      submitButtonTestID,
      submitIcon,
      isSubmitDisabled,
      isSubmitLoading,
      preserveTextOnSubmit,
      attachments,
      cwd,
      getAttachmentMenuItems,
      onAttachButtonRef,
      onAddImages,
      onPasteFiles,
      onPasteImages,
      client,
      isReadyForDictation,
      placeholder,
      autoFocus,
      autoFocusKey,
      disabled,
      leftContent,
      beforeVoiceContent,
      voiceModeContent,
      activeActionContent,
      voiceServerId,
      voiceAgentId,
      isAgentRunning,
      defaultSendBehavior,
      sendShortcut,
      muteAudioWhileDictating,
      onQueue,
      onSubmitLoadingPress,
      onKeyPressCallback,
      onSelectionChangeCallback,
      onFocusChange,
      onHeightChange,
      inputWrapperStyle,
      attachmentSlot,
      inputMode,
      readOnly,
      textReplacement,
      submitLabel,
      prompt,
    } = resolveMessageInputProps(props);
    const { isPaneFocused } = useComposerKeyboardScope();
    const mode = resolveComposerInputMode(inputMode);
    const { t } = useTranslation();
    const isCompact = useIsCompactFormFactor();
    const { height: windowHeight } = useWindowDimensions();
    const editingSession = useComposerEditingSession(inputMode, props.editingSession);
    const isFullscreen = useComposerFullscreen(editingSession);
    const maxInputHeight = resolveMaxInputHeight(windowHeight, isCompact);
    const controlSizing = controlSizingForLayout(isCompact);
    const toolbarGlyph = toolbarGlyphsFor(controlSizing).icon;
    const discGlyphSize = TOOLBAR_DISC_GLYPH_SIZES[controlSizing];
    const toast = useToast();
    const voice = useVoiceOptional();
    const voiceMuteToggleKeys = useShortcutKeys("paseo/message-input.voice-mute-toggle");
    const dictationToggleKeys = useShortcutKeys("paseo/message-input.dictation-toggle");
    const focusInputKeys = useShortcutKeys("paseo/message-input.focus");
    const layoutDeferral = useLayoutCommitDeferral();
    const [isInputFocused, setSessionInputFocused] = useSessionFocusState(editingSession);
    useKeyboardFocusSurface("message-input", isInputFocused && isPaneFocused);
    // Web text is DOM-owned between deferred draft publications. The action button only needs
    // this boundary, so publish empty/non-empty transitions without rerendering for every key.
    const initialHasLiveText = value.trim().length > 0;
    const [liveTextPresence, setLiveTextPresence] = useState(() => ({
      replacementKey: textReplacement.key,
      hasLiveText: initialHasLiveText,
    }));
    const replacementHasLiveText = textReplacement.text.trim().length > 0;
    if (liveTextPresence.replacementKey !== textReplacement.key) {
      setLiveTextPresence({
        replacementKey: textReplacement.key,
        hasLiveText: replacementHasLiveText,
      });
    }
    const hasLiveText =
      liveTextPresence.replacementKey === textReplacement.key
        ? liveTextPresence.hasLiveText
        : replacementHasLiveText;
    const hasLiveTextRef = useRef(hasLiveText);
    hasLiveTextRef.current = hasLiveText;
    const rootRef = useRef<View | null>(null);
    const inputWrapperRef = useRef<View | null>(null);
    const textInputRef = useRef<PromptEditorHandle | null>(null);
    const isInputFocusedRef = useRef(false);
    const focusIntentRef = useRef(false);
    const valueRef = useRef(value);
    const selectionRef = useRef({ start: value.length, end: value.length });
    const paneFocusedRef = useRef(isPaneFocused);
    paneFocusedRef.current = isPaneFocused;
    const appliedTextReplacementKeyRef = useRef(textReplacement.key);
    const appliedDocumentKeyRef = useRef(textReplacement.documentKey);
    const [promptResetKey, setPromptResetKey] = useState(textReplacement.key);
    const nextPromptResetKey = resolvePromptResetKey(promptResetKey, textReplacement);
    if (nextPromptResetKey !== promptResetKey) setPromptResetKey(nextPromptResetKey);
    // Counted per loaded text; the editor reports again for the next one.
    const [renderedLines, setRenderedLines] = useKeyedState(promptResetKey, 1);
    const updateLiveTextPresence = useCallback((text: string) => {
      const nextHasLiveText = text.trim().length > 0;
      if (hasLiveTextRef.current === nextHasLiveText) return;
      hasLiveTextRef.current = nextHasLiveText;
      setLiveTextPresence((current) =>
        current.hasLiveText === nextHasLiveText
          ? current
          : { replacementKey: current.replacementKey, hasLiveText: nextHasLiveText },
      );
    }, []);

    const readInputSnapshot = useCallback(
      () =>
        textInputRef.current?.getSnapshot() ?? {
          text: valueRef.current,
          selection: selectionRef.current,
        },
      [],
    );
    // The compact and desktop screens mount the editor in different trees, so a
    // viewport that crosses the breakpoint remounts it. The draft owner brings the
    // text back; the session brings the caret and focus intent back. On web the
    // owner may still hold an unpublished edit while the new editor mounts, so the
    // caret is placed now against the text on screen and again when the owner's
    // hydrated text arrives.
    const retainedSelectionRef = useRef<{ start: number; end: number } | null>(null);
    // A blurred or replaced input may never report the blur. Deferring focus observer sync during
    // a split workspace transition keeps Commit 1 free of SyncLane updates while local focus state
    // already reset for the incoming editingSession during render above.
    const cancelDeferredFocusSyncRef = useRef<(() => void) | null>(null);
    const scheduleFocusSync = useStableEvent((focused: boolean) => {
      cancelDeferredFocusSyncRef.current?.();
      cancelDeferredFocusSyncRef.current =
        applyOrDeferLayoutUpdate(layoutDeferral, () => {
          cancelDeferredFocusSyncRef.current = null;
          if (isInputFocusedRef.current !== focused) return;
          setSessionInputFocused(focused);
          onFocusChange?.(focused);
        }) ?? null;
    });

    const forgetInputFocus = useStableEvent(() => {
      if (!isInputFocusedRef.current) return;
      isInputFocusedRef.current = false;
      scheduleFocusSync(false);
    });
    const boundSessionRef = useRef(editingSession);
    useLayoutEffect(() => {
      // A mounted composer can move to another conversation. Focus and caret belong to the
      // session it left, which recorded them just before this.
      if (boundSessionRef.current !== editingSession) {
        boundSessionRef.current = editingSession;
        textInputRef.current?.blur();
        forgetInputFocus();
      }
      focusIntentRef.current = false;
      retainedSelectionRef.current = null;
      const retained = editingSession.takeEditor();
      if (retained) {
        const text = textInputRef.current?.getText() ?? valueRef.current;
        const selection = resolveRetainedSelection(retained.selection, text.length);
        retainedSelectionRef.current = retained.selection;
        selectionRef.current = selection;
        textInputRef.current?.setSelection(selection);
        if (retained.focused && hasFinePointer()) {
          focusIntentRef.current = true;
          if (paneFocusedRef.current) textInputRef.current?.focus();
        }
      }
      return () => {
        editingSession.retainEditor({
          selection: readInputSnapshot().selection,
          focused: isInputFocusedRef.current || focusIntentRef.current,
        });
      };
    }, [editingSession, forgetInputFocus, readInputSnapshot]);

    const exitFullscreen = useCallback(() => editingSession.setFullscreen(false), [editingSession]);
    const enterFullscreen = useCallback(() => editingSession.setFullscreen(true), [editingSession]);

    // The conversation sizes itself against the inline composer; fullscreen covers it.
    const handleComposerLayout = useCallback(
      (event: LayoutChangeEvent) => {
        if (!isFullscreen) onHeightChange?.(event.nativeEvent.layout.height);
      },
      [isFullscreen, onHeightChange],
    );

    const replaceText = useCallback(
      (nextText: string, selection?: PromptSelection, options?: PromptReplaceOptions) => {
        valueRef.current = nextText;
        updateLiveTextPresence(nextText);
        selectionRef.current = selection ?? { start: nextText.length, end: nextText.length };
        // Clearing the composer starts a fresh history, unless the caller asked for a step.
        if (nextText === "" && options?.undoable !== true) {
          textInputRef.current?.reset();
        } else {
          textInputRef.current?.replaceText(nextText, selectionRef.current, options);
        }
        onChangeText(nextText);
        // iOS does not emit a selection event for a programmatic text replacement.
        onSelectionChangeCallback?.(selectionRef.current);
      },
      [onChangeText, onSelectionChangeCallback, updateLiveTextPresence],
    );

    useLayoutEffect(
      () =>
        editingSession.attachEditor({
          getText: () => textInputRef.current?.getText() ?? valueRef.current,
          replaceText,
          focus: () => textInputRef.current?.focus(),
        }),
      [editingSession, replaceText],
    );

    useImperativeHandle(ref, () => ({
      focus: () => {
        textInputRef.current?.focus();
      },
      isFocused: () => textInputRef.current?.isFocused() ?? false,
      blur: () => {
        textInputRef.current?.blur();
      },
      getText: () => textInputRef.current?.getText() ?? valueRef.current,
      getInputSnapshot: readInputSnapshot,
      replaceText,
      setSelection: (selection) => {
        const text = textInputRef.current?.getText() ?? valueRef.current;
        const clamped = resolveRetainedSelection(selection, text.length);
        selectionRef.current = clamped;
        textInputRef.current?.setSelection(clamped);
      },
      runKeyboardAction: (action) =>
        runMessageInputKeyboardAction(action, {
          focusInput: () => textInputRef.current?.focus(),
          dictationDecision: awaitsDecision
            ? {
                retry: () => {
                  sendAfterTranscriptRef.current = false;
                  return retryFailedDictation();
                },
                discard: discardFailedDictation,
              }
            : null,
          isDictationRecording: isDictationActive,
          isDictationProcessing: isDictationProcessingActive,
          markTranscriptForSend: () => {
            sendAfterTranscriptRef.current = true;
          },
          confirmDictation,
          cancelDictation,
          startDictation: startDictationIfAvailable,
          toggleRealtimeVoice: handleToggleRealtimeVoiceShortcut,
          isRealtimeVoiceActive: isRealtimeVoiceForCurrentAgent,
          toggleRealtimeVoiceMute: () => voice?.toggleMute(),
        }),
    }));
    const sendAfterTranscriptRef = useRef(false);
    const serverInfo = useSessionStore(
      useCallback(
        (state) => {
          if (!voiceServerId) {
            return null;
          }
          return state.sessions[voiceServerId]?.serverInfo ?? null;
        },
        [voiceServerId],
      ),
    );

    // Before paint: a composer that moved to another draft must not act on the last one's text.
    useLayoutEffect(() => {
      if (appliedTextReplacementKeyRef.current === textReplacement.key) return;
      const switchedDocument = appliedDocumentKeyRef.current !== textReplacement.documentKey;
      appliedTextReplacementKeyRef.current = textReplacement.key;
      appliedDocumentKeyRef.current = textReplacement.documentKey;
      // Moving to another document already mounts a fresh native input (or reloads the web
      // editor), so resetting it again would discard the fresh input and trigger a SyncLane pass.
      const resetInput =
        !switchedDocument && shouldResetPromptInput(valueRef.current, textReplacement, isNative);
      valueRef.current = textReplacement.text;
      // `hasLiveText` was already synchronized for `textReplacement.key` during render above, so
      // this layout effect does not schedule a SyncLane state update when switching drafts.
      const retainedSelection =
        textReplacement.kind === "replace" ? null : retainedSelectionRef.current;
      // Another draft's initial text is followed by its hydrated text, which needs the caret too.
      if (textReplacement.kind !== "initial") retainedSelectionRef.current = null;
      let cancelDeferredReset: (() => void) | undefined;
      if (resetInput) {
        const expectedKey = textReplacement.key;
        cancelDeferredReset = applyOrDeferLayoutUpdate(layoutDeferral, () => {
          if (appliedTextReplacementKeyRef.current !== expectedKey || valueRef.current !== "") {
            return;
          }
          textInputRef.current?.reset();
        });
      } else if (textReplacement.kind === "replace") {
        textInputRef.current?.replaceText(textReplacement.text);
      }
      if (textReplacement.kind !== "replace") {
        // The editor holds this text with a fresh history, from its keys or the reset above.
        const selection = retainedSelection
          ? resolveRetainedSelection(retainedSelection, textReplacement.text.length)
          : { start: textReplacement.text.length, end: textReplacement.text.length };
        selectionRef.current = selection;
        if (retainedSelection && textReplacement.text !== "") {
          textInputRef.current?.setSelection(selection);
        }
      }
      return cancelDeferredReset;
    }, [layoutDeferral, textReplacement]);

    const reportUnmountFocusLoss = useStableEvent(() => {
      cancelDeferredFocusSyncRef.current?.();
      cancelDeferredFocusSyncRef.current = null;
      onFocusChange?.(false);
    });
    useEffect(() => () => reportUnmountFocusLoss(), [reportUnmountFocusLoss]);

    const handleDictationTranscript = useCallback(
      (text: string, _meta: { requestId: string }) => {
        const autoSend = sendAfterTranscriptRef.current;
        sendAfterTranscriptRef.current = false;
        applyDictationTranscript(text, {
          isSubmitDisabled,
          value: valueRef.current,
          defaultSendBehavior,
          isAgentRunning,
          onQueue,
          onSubmit,
          replaceText,
          attachments,
          cwd,
          autoSend,
        });
      },
      [
        replaceText,
        onSubmit,
        onQueue,
        attachments,
        cwd,
        isAgentRunning,
        defaultSendBehavior,
        isSubmitDisabled,
      ],
    );

    const handleDictationError = useCallback(
      (error: Error) => {
        console.error("[MessageInput] Dictation error:", error);
        toast.error(error.message);
      },
      [toast],
    );

    const dictationUnavailableMessage = resolveVoiceUnavailableMessage({
      serverInfo,
      mode: "dictation",
    });

    const canStartDictation = useCallback(
      () =>
        computeCanStartDictation({
          isReadyForDictation,
          disabled,
          dictationUnavailableMessage,
        }),
      [disabled, dictationUnavailableMessage, isReadyForDictation],
    );

    const isConnected = client?.isConnected ?? false;
    const isDictationStartEnabled = computeIsDictationStartEnabled(isReadyForDictation, disabled);

    const voiceTargetKey = buildComposerTargetKey(voiceServerId, voiceAgentId);
    useLayoutEffect(() => {
      sendAfterTranscriptRef.current = false;
    }, [voiceTargetKey]);

    const {
      isRecording: isDictating,
      isRecordingActive: isDictationActive,
      isProcessing: isDictationProcessing,
      isProcessingActive: isDictationProcessingActive,
      partialTranscript: _dictationPartialTranscript,
      volume: dictationVolume,
      duration: dictationDuration,
      error: dictationError,
      startError: dictationStartError,
      clearStartError: clearDictationStartError,
      status: dictationStatus,
      startDictation,
      cancelDictation,
      confirmDictation,
      retryFailedDictation,
      discardFailedDictation,
    } = useDictation({
      targetKey: voiceTargetKey,
      client,
      onTranscript: handleDictationTranscript,
      onError: handleDictationError,
      canStart: canStartDictation,
      enableDuration: true,
      muteAudioWhileDictating,
    });

    const isRealtimeVoiceForCurrentAgent = computeIsRealtimeVoiceForAgent(
      voice,
      voiceServerId,
      voiceAgentId,
    );
    const hasEmptyResult = dictationStatus.kind === "empty";
    const awaitsDecision = awaitsDictationDecision(dictationStatus);
    const showDictationOverlay = computeShouldShowDictationOverlay(
      isDictating,
      isDictationProcessing,
      dictationStatus,
    );
    // Restore prior editing focus after navigation only for fine pointers.
    // Restoring touch focus would reopen the software keyboard.
    // Read pointer capability when restoring, without making a pointer change itself
    // a focus trigger.
    useLayoutEffect(() => {
      const finePointer = hasFinePointer();
      if (!isPaneFocused && isWeb && !finePointer) {
        // Hiding a retained tab only blurs its editor after the browser renders.
        // A quick return before that frame would otherwise keep touch focus.
        textInputRef.current?.blur();
      } else if (isPaneFocused && focusIntentRef.current && finePointer) {
        textInputRef.current?.focus();
      }
    }, [isPaneFocused]);

    useLayoutEffect(() => {
      if (showDictationOverlay || !paneFocusedRef.current || !focusIntentRef.current) return;
      if (!isWeb || !hasFinePointer()) return;
      // Hiding the editor can leave focus on the document. Respect any new focus target.
      if (document.activeElement === document.body) {
        textInputRef.current?.focus();
      } else if (!isInputFocusedRef.current) {
        focusIntentRef.current = false;
      }
    }, [showDictationOverlay]);
    const showRealtimeOverlay = isRealtimeVoiceForCurrentAgent;
    const showOverlay = showDictationOverlay || showRealtimeOverlay;
    const surfacePresentation = resolveComposerSurfacePresentation(showOverlay);

    useEffect(() => {
      if (isDictating || isDictationProcessing) {
        return;
      }
      sendAfterTranscriptRef.current = false;
    }, [dictationStatus, isDictating, isDictationProcessing]);

    useEffect(() => {
      if (showRealtimeOverlay) {
        clearDictationStartError();
      }
    }, [showRealtimeOverlay, clearDictationStartError]);

    const startDictationIfAvailable = useCallback(() => {
      clearDictationStartError();
      return startDictationIfAvailableImpl({
        dictationUnavailableMessage,
        canStartDictation,
        toast,
        startDictation,
        exitFullscreen,
      });
    }, [
      canStartDictation,
      clearDictationStartError,
      dictationUnavailableMessage,
      startDictation,
      toast,
      exitFullscreen,
    ]);

    const handleVoicePress = useStableEvent(() =>
      handleVoicePressImpl({
        isRealtimeVoiceForCurrentAgent,
        voice,
        isDictating,
        cancelDictation,
        startDictationIfAvailable,
      }),
    );

    const handleCancelRecording = useCallback(async () => {
      await cancelDictation();
    }, [cancelDictation]);

    const handleAcceptRecording = useCallback(async () => {
      sendAfterTranscriptRef.current = false;
      await confirmDictation();
    }, [confirmDictation]);

    const handleAcceptAndSendRecording = useCallback(async () => {
      sendAfterTranscriptRef.current = true;
      await confirmDictation();
    }, [confirmDictation]);

    const handleRetryFailedRecording = useCallback(() => {
      void retryFailedDictation();
    }, [retryFailedDictation]);

    const handleDiscardFailedRecording = useCallback(() => {
      discardFailedDictation();
    }, [discardFailedDictation]);

    const handleStopRealtimeVoice = useCallback(async () => {
      try {
        await stopRealtimeVoice({
          voice,
          isRealtimeVoiceForCurrentAgent,
          isAgentRunning,
          client,
          voiceAgentId,
        });
      } catch (error) {
        console.error("[MessageInput] Failed to stop realtime voice", error);
        const message = extractErrorMessage(error);
        if (message && message.trim().length > 0) {
          toast.error(message);
        }
      }
    }, [client, isAgentRunning, isRealtimeVoiceForCurrentAgent, toast, voice, voiceAgentId]);

    const handleToggleRealtimeVoiceShortcut = useCallback(() => {
      toggleRealtimeVoiceImpl({
        voice,
        voiceServerId,
        voiceAgentId,
        isConnected,
        disabled,
        isAgentRunning,
        handleStopRealtimeVoice,
        toast,
        interruptBeforeVoiceMessage: t("composer.voice.interruptBeforeVoice"),
        exitFullscreen,
      });
    }, [
      disabled,
      handleStopRealtimeVoice,
      exitFullscreen,
      isAgentRunning,
      isConnected,
      t,
      toast,
      voice,
      voiceAgentId,
      voiceServerId,
    ]);

    const handleSendMessage = useCallback(() => {
      const liveValue = textInputRef.current?.getText() ?? valueRef.current;
      if (!preserveTextOnSubmit) {
        updateLiveTextPresence("");
      }
      sendMessageImpl({
        value: liveValue,
        attachments,
        hasExternalContent,
        allowEmptySubmit,
        cwd,
        isAgentRunning,
        onSubmit,
        exitFullscreen,
      });
    }, [
      allowEmptySubmit,
      attachments,
      cwd,
      onSubmit,
      isAgentRunning,
      hasExternalContent,
      preserveTextOnSubmit,
      updateLiveTextPresence,
      exitFullscreen,
    ]);

    const handleQueueMessage = useCallback(
      () =>
        queueMessageImpl({
          value: textInputRef.current?.getText() ?? valueRef.current,
          attachments,
          cwd,
          onQueue,
          replaceText,
          exitFullscreen,
        }),
      [attachments, cwd, onQueue, replaceText, exitFullscreen],
    );

    const handleDefaultSendAction = useStableEvent(() => {
      runDefaultSendAction({
        defaultSendBehavior,
        isAgentRunning,
        onQueue,
        handleSendMessage,
        handleQueueMessage,
      });
      if (hasFinePointer()) {
        textInputRef.current?.focus();
      }
    });

    const handleAlternateSendAction = useCallback(() => {
      runAlternateSendAction({
        defaultSendBehavior,
        isAgentRunning,
        onQueue,
        handleSendMessage,
        handleQueueMessage,
      });
    }, [defaultSendBehavior, isAgentRunning, handleSendMessage, handleQueueMessage, onQueue]);

    const alternateSendAction = resolveAlternateSendAction({
      defaultSendBehavior,
      isAgentRunning,
      onQueue,
    });

    const handleLongPressSend = useStableEvent(() => {
      if (alternateSendAction && supportsTouchHaptics) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      handleAlternateSendAction();
    });

    const handlePaste = useComposerPaste({
      documentKey: textReplacement.documentKey,
      isConnected,
      isSubmitLoading,
      disabled,
      isDictating,
      isRealtimeVoiceForCurrentAgent,
      onAddImages,
      onPasteFiles,
      onPasteImages,
    });

    const handleSelectionChange = useCallback(
      (selection: PromptSelection) => {
        selectionRef.current = selection;
        onSelectionChangeCallback?.(selection);
      },
      [onSelectionChangeCallback],
    );

    const hasHardwareKeyboard = useHardwareKeyboardPresent();
    const shouldHandleKeyPress = supportsConfigurableComposerSendKeys;
    const shouldSubmitOnEnter = resolveShouldSubmitOnEnter({
      supportsConfigurableComposerSendKeys,
      hasHardwareKeyboard,
      isElectron: getIsElectron(),
    });
    const composerSubmitBehavior = resolveComposerSubmitBehavior(
      shouldSubmitOnEnter,
      sendShortcut,
      isWeb,
    );

    const handleDesktopKeyPress = useCallback(
      (event: PromptKeyEvent) => {
        handleDesktopKeyPressImpl(event, {
          onKeyPressCallback,
          submitOnEnter: shouldSubmitOnEnter,
          sendShortcut,
          isAgentRunning,
          onQueue,
          isSubmitDisabled,
          isSubmitLoading,
          disabled,
          handleAlternateSendAction,
          handleDefaultSendAction,
        });
      },
      [
        onKeyPressCallback,
        shouldSubmitOnEnter,
        sendShortcut,
        isAgentRunning,
        onQueue,
        isSubmitDisabled,
        isSubmitLoading,
        disabled,
        handleAlternateSendAction,
        handleDefaultSendAction,
      ],
    );

    const primaryActionKind = resolvePrimaryActionKind({
      hasSendableContent: hasSendableComposerContent({
        hasText: hasLiveText,
        attachments,
        hasExternalContent,
      }),
      allowEmptySubmit,
      isAgentRunning,
      isSubmitLoading,
      offersVoiceMode: voiceModeContent != null,
    });
    const { canPressLoadingButton, isSendButtonDisabled, defaultActionQueues } =
      computeSendButtonState({
        disabled,
        isSubmitDisabled,
        isSubmitLoading,
        onSubmitLoadingPress,
        defaultSendBehavior,
        isAgentRunning,
      });
    useIosHardwareKeyboardSubmit({
      isEnabled: isInputFocused && !isSendButtonDisabled,
      onSubmit: handleDefaultSendAction,
    });
    const submitAccessibilityLabel = resolveSubmitAccessibilityLabel({
      submitButtonAccessibilityLabel,
      canPressLoadingButton,
      defaultActionQueues,
      defaultSendBehavior,
      isAgentRunning,
      t,
    });
    const submitAccessibilityHint = resolveSubmitAccessibilityHint({
      canPressLoadingButton,
      alternateSendAction,
      t,
    });

    const voiceButtonAccessibilityLabel = resolveVoiceAccessibilityLabel({
      isRealtimeVoiceForCurrentAgent,
      isMuted: Boolean(voice?.isMuted),
      isDictating,
      t,
    });

    const voiceTooltipText = resolveVoiceTooltipText({
      isRealtimeVoiceForCurrentAgent,
      isMuted: Boolean(voice?.isMuted),
      t,
    });

    const sendTooltipLabel = resolveSendTooltipLabel({
      submitButtonAccessibilityLabel,
      defaultActionQueues,
      t,
    });

    const handleInputChange = useCallback(
      (nextValue: string) => {
        valueRef.current = nextValue;
        updateLiveTextPresence(nextValue);
        onChangeText(nextValue);
      },
      [onChangeText, updateLiveTextPresence],
    );

    const handleInputFocus = useCallback(() => {
      focusIntentRef.current = true;
      isInputFocusedRef.current = true;
      scheduleFocusSync(true);
    }, [scheduleFocusSync]);

    const handleInputBlur = useCallback(() => {
      // Hiding the editor for dictation or pane navigation preserves focus intent.
      if (paneFocusedRef.current && !showDictationOverlay) focusIntentRef.current = false;
      isInputFocusedRef.current = false;
      scheduleFocusSync(false);
    }, [scheduleFocusSync, showDictationOverlay]);

    const handlePasteError = useCallback(
      (message: string) => {
        console.error("[MessageInput] Native paste failed:", message);
        toast.error(t("composer.errors.pasteImageFailed"));
      },
      [t, toast],
    );

    const attachButtonStyle = useCallback(
      ({ hovered, pressed }: { hovered?: boolean; pressed?: boolean }) => [
        styles.attachButton,
        Boolean(hovered || pressed) && styles.iconButtonHovered,
        (!isConnected || disabled) && styles.buttonDisabled,
      ],
      [isConnected, disabled],
    );

    const voiceButtonStyle = useCallback(
      ({ hovered, pressed }: { hovered?: boolean; pressed?: boolean }) => [
        styles.voiceButton,
        Boolean(hovered || pressed) && !isDictating && styles.iconButtonHovered,
        Boolean(pressed) && isDictating && styles.discPressed,
        !isDictationStartEnabled && styles.buttonDisabled,
      ],
      [isDictating, isDictationStartEnabled],
    );

    const handleRealtimeVoiceStop = useCallback(() => {
      void handleStopRealtimeVoice();
    }, [handleStopRealtimeVoice]);

    const showFocusBorder = isInputFocused && !readOnly && !disabled;
    const inputWrapperCombinedStyle = useMemo(
      () => [
        styles.inputWrapper,
        Platform.OS !== "ios" && isCompact && !isFullscreen && styles.inputWrapperCompact,
        readOnly && styles.inputWrapperReadOnly,
        showFocusBorder && styles.inputWrapperFocused,
        inputWrapperStyle,
        hasEmptyResult && { display: "none" as const },
        { opacity: surfacePresentation.input.opacity },
      ],
      [
        inputWrapperStyle,
        isCompact,
        isFullscreen,
        readOnly,
        showFocusBorder,
        hasEmptyResult,
        surfacePresentation.input.opacity,
      ],
    );
    // Static content grows with its own text instead of the editor's height bounds.
    const readOnlyTextStyle = useMemo(
      () => [styles.readOnlyText, mode.isMonospace && styles.readOnlyTextMonospace],
      [mode.isMonospace],
    );
    // Fullscreen always shows Send; without content it is disabled, and looks it.
    // With nothing to send and no voice mode, a disabled Send holds the trailing disc so the row
    // does not shift when typing starts.
    const sendStandsIn = isFullscreen || primaryActionKind === "none";
    const presentedActionKind: PrimaryActionKind = sendStandsIn ? "send" : primaryActionKind;
    const isPresentedSendDisabled = resolvePresentationSendDisabled({
      standsIn: sendStandsIn,
      disabled: isSendButtonDisabled,
      hasText: hasLiveText,
      attachments,
      hasExternalContent,
      allowEmpty: allowEmptySubmit,
    });
    const sendButtonCombinedStyle = useCallback(
      ({ pressed }: { pressed?: boolean }) => [
        styles.sendButton,
        Boolean(pressed) && styles.discPressed,
        isPresentedSendDisabled && styles.buttonDisabled,
      ],
      [isPresentedSendDisabled],
    );
    const overlayContainerStyle = useMemo(
      () => [
        !hasEmptyResult && styles.overlayContainer,
        { opacity: surfacePresentation.overlay.opacity },
      ],
      [hasEmptyResult, surfacePresentation.overlay.opacity],
    );

    const renderAttachButtonIcon = useCallback(
      ({ hovered }: { hovered?: boolean }) => (
        <AttachButtonIcon
          hovered={Boolean(hovered)}
          onAttachButtonRef={onAttachButtonRef}
          glyph={toolbarGlyph}
        />
      ),
      [onAttachButtonRef, toolbarGlyph],
    );

    const renderVoiceButtonIcon = useCallback(
      ({ hovered }: { hovered?: boolean }) => (
        <VoiceButtonIcon
          hovered={Boolean(hovered)}
          isDictating={isDictating}
          isMutedRealtime={Boolean(isRealtimeVoiceForCurrentAgent && voice?.isMuted)}
          glyph={toolbarGlyph}
          discGlyphSize={discGlyphSize}
        />
      ),
      [isDictating, isRealtimeVoiceForCurrentAgent, voice?.isMuted, toolbarGlyph, discGlyphSize],
    );

    const isSendPrimaryAction = presentedActionKind === "send";
    const primaryActionSlotContent = resolvePrimaryActionSlotContent(
      presentedActionKind,
      activeActionContent,
      voiceModeContent,
    );
    const sendButton = useMemo(
      () => (
        <PrimaryAction
          isSend={isSendPrimaryAction}
          slotContent={primaryActionSlotContent}
          shouldShow
          canPressLoadingButton={canPressLoadingButton}
          onSubmitLoadingPress={onSubmitLoadingPress}
          onDefaultSendAction={handleDefaultSendAction}
          onLongPressSend={handleLongPressSend}
          isSendButtonDisabled={isPresentedSendDisabled}
          submitAccessibilityLabel={submitAccessibilityLabel}
          submitAccessibilityHint={submitAccessibilityHint}
          sendButtonCombinedStyle={sendButtonCombinedStyle}
          isSubmitLoading={isSubmitLoading}
          submitIcon={submitIcon}
          submitLabel={submitLabel}
          submitButtonTestID={submitButtonTestID}
          glyph={toolbarGlyph}
          sendKeys={resolveSendKeys(sendShortcut)}
          sendTooltipLabel={sendTooltipLabel}
        />
      ),
      [
        isSendPrimaryAction,
        primaryActionSlotContent,
        canPressLoadingButton,
        onSubmitLoadingPress,
        handleDefaultSendAction,
        handleLongPressSend,
        isPresentedSendDisabled,
        submitAccessibilityLabel,
        submitAccessibilityHint,
        sendButtonCombinedStyle,
        isSubmitLoading,
        submitIcon,
        submitLabel,
        submitButtonTestID,
        toolbarGlyph,
        sendShortcut,
        sendTooltipLabel,
      ],
    );
    const textSurface = useMemo(
      () => (
        <RenderProfile id="ComposerTextSurface">
          <ComposerTextSurface
            readOnly={readOnly}
            value={
              readOnly
                ? value
                : resolveComposerSurfaceText(
                    valueRef.current,
                    textReplacement,
                    appliedTextReplacementKeyRef.current,
                  )
            }
            resetKey={nextPromptResetKey}
            documentKey={textReplacement.documentKey}
            editorRef={textInputRef}
            monospace={mode.isMonospace}
            minHeight={MIN_INPUT_HEIGHT}
            maxHeight={maxInputHeight}
            readOnlyTextStyle={readOnlyTextStyle}
            placeholder={placeholder ?? t("composer.placeholders.fallback")}
            accessibilityLabel={t(mode.accessibilityLabelKey)}
            onChangeText={handleInputChange}
            onFocus={handleInputFocus}
            onBlur={handleInputBlur}
            editable={
              !hasEmptyResult && !isDictating && !isRealtimeVoiceForCurrentAgent && !disabled
            }
            reserveEnter={composerSubmitBehavior === "submit"}
            onKeyPress={shouldHandleKeyPress ? handleDesktopKeyPress : undefined}
            onSelectionChange={handleSelectionChange}
            onPaste={handlePaste}
            onPasteError={handlePasteError}
            fullscreen={isFullscreen}
            compact={isCompact}
            onRenderedLinesChange={setRenderedLines}
            prompt={prompt}
            focusHintVisible={
              !isFullscreen &&
              supportsConfigurableComposerSendKeys &&
              !isInputFocused &&
              !hasLiveText
            }
            focusInputKeys={focusInputKeys}
            focusHintLabel={t("composer.input.focusHint", {
              shortcut: focusInputKeys ? formatShortcut(focusInputKeys[0], getShortcutOs()) : "",
            })}
          />
        </RenderProfile>
      ),
      [
        readOnly,
        textReplacement,
        nextPromptResetKey,
        mode.isMonospace,
        maxInputHeight,
        readOnlyTextStyle,
        placeholder,
        t,
        mode.accessibilityLabelKey,
        handleInputChange,
        handleInputFocus,
        handleInputBlur,
        hasEmptyResult,
        isDictating,
        isRealtimeVoiceForCurrentAgent,
        disabled,
        composerSubmitBehavior,
        shouldHandleKeyPress,
        handleDesktopKeyPress,
        handleSelectionChange,
        handlePaste,
        handlePasteError,
        isFullscreen,
        isCompact,
        isInputFocused,
        hasLiveText,
        value,
        focusInputKeys,
        prompt,
        setRenderedLines,
      ],
    );
    const leadingEdge = resolveComposerLeadingEdge({
      showsAttach: mode.showAttachments,
      showsAgentControls: leftContent != null,
    });
    // The trailing control is always a disc: voice mode, then Send or Stop.
    const trailingEdge = "disc";
    const buttonRowStyle = useMemo(
      () => [
        styles.buttonRow,
        {
          marginLeft: -composerToolbarOverhang(leadingEdge, controlSizing),
          marginRight: -composerToolbarOverhang(trailingEdge, controlSizing),
        },
      ],
      [controlSizing, leadingEdge, trailingEdge],
    );
    const toolbar = useMemo(
      () => (
        <>
          {!isFullscreen && !showOverlay && dictationStartError ? (
            <Text accessibilityRole="alert" style={styles.dictationStartError}>
              {t(`message.dictation.${dictationStartError}`)}
            </Text>
          ) : null}
          <View style={isFullscreen ? styles.hiddenToolbar : buttonRowStyle}>
            {/* Toolbar left: attachment button + agent controls */}
            <View style={styles.leftButtonGroup}>
              {!isFullscreen && (
                <AttachmentDropdown
                  visible={mode.showAttachments}
                  isConnected={isConnected}
                  disabled={disabled}
                  attachButtonStyle={attachButtonStyle}
                  renderAttachButtonIcon={renderAttachButtonIcon}
                  getAttachmentMenuItems={getAttachmentMenuItems}
                  addAttachmentLabel={t("composer.input.addAttachment")}
                />
              )}
              {leftContent}
            </View>

            {/* Right: dictation, then the trailing action (voice mode, send or stop) */}
            {!isFullscreen && (
              <View style={styles.rightButtonGroup}>
                {beforeVoiceContent}
                <VoiceButtonTooltip
                  visible={mode.showVoice}
                  onVoicePress={handleVoicePress}
                  isDictationStartEnabled={isDictationStartEnabled}
                  voiceButtonAccessibilityLabel={voiceButtonAccessibilityLabel}
                  voiceButtonStyle={voiceButtonStyle}
                  renderVoiceButtonIcon={renderVoiceButtonIcon}
                  voiceTooltipText={voiceTooltipText}
                  isRealtimeVoiceForCurrentAgent={isRealtimeVoiceForCurrentAgent}
                  voiceMuteToggleKeys={voiceMuteToggleKeys}
                  dictationToggleKeys={dictationToggleKeys}
                />
                <View style={styles.trailingDisc}>{sendButton}</View>
              </View>
            )}
          </View>
        </>
      ),
      [
        buttonRowStyle,
        isFullscreen,
        mode.showAttachments,
        isConnected,
        disabled,
        attachButtonStyle,
        renderAttachButtonIcon,
        getAttachmentMenuItems,
        t,
        leftContent,
        beforeVoiceContent,
        mode.showVoice,
        showOverlay,
        dictationStartError,
        handleVoicePress,
        isDictationStartEnabled,
        voiceButtonAccessibilityLabel,
        voiceButtonStyle,
        renderVoiceButtonIcon,
        voiceTooltipText,
        isRealtimeVoiceForCurrentAgent,
        voiceMuteToggleKeys,
        dictationToggleKeys,
        sendButton,
      ],
    );
    const voiceOverlay = useMemo(
      () =>
        showDictationOverlay || showRealtimeOverlay ? (
          <View
            style={overlayContainerStyle}
            pointerEvents={surfacePresentation.overlay.pointerEvents}
          >
            <MessageInputOverlay
              showDictationOverlay={showDictationOverlay}
              showRealtimeOverlay={showRealtimeOverlay}
              voice={voice}
              dictationVolume={dictationVolume}
              dictationDuration={dictationDuration}
              isDictating={isDictating}
              isDictationProcessing={isDictationProcessing}
              dictationStatus={dictationStatus}
              dictationError={dictationError}
              onCancelRecording={handleCancelRecording}
              onAcceptRecording={handleAcceptRecording}
              onAcceptAndSendRecording={handleAcceptAndSendRecording}
              onRetryFailedRecording={handleRetryFailedRecording}
              onDiscardFailedRecording={handleDiscardFailedRecording}
              onRealtimeVoiceStop={handleRealtimeVoiceStop}
            />
          </View>
        ) : null,
      [
        overlayContainerStyle,
        surfacePresentation.overlay.pointerEvents,
        showDictationOverlay,
        showRealtimeOverlay,
        voice,
        dictationVolume,
        dictationDuration,
        isDictating,
        isDictationProcessing,
        dictationStatus,
        dictationError,
        handleCancelRecording,
        handleAcceptRecording,
        handleAcceptAndSendRecording,
        handleRetryFailedRecording,
        handleDiscardFailedRecording,
        handleRealtimeVoiceStop,
      ],
    );
    return (
      <View
        ref={rootRef}
        style={
          isFullscreen
            ? styles.fullscreenContainer
            : [styles.container, Platform.OS === "ios" && isCompact && styles.inputWrapperCompact]
        }
        testID="message-input-root"
        // The editor's native parent is its nearest stacking-context ancestor. Inline
        // iOS styles here (shadow) and on the input wrapper (clipping) form one and the
        // fullscreen styles do not, so without these the toggle re-parents the editor
        // and UIKit drops its focus and keyboard.
        collapsable={false}
        onLayout={handleComposerLayout}
      >
        <MessageInputAutoFocus
          enabled={autoFocus}
          autoFocusKey={autoFocusKey}
          textInputRef={textInputRef}
        />
        <ComposerInputPresentation
          fullscreen={isFullscreen}
          controlSizing={controlSizing}
          surface={textSurface}
          toolbar={toolbar}
          send={sendButton}
          error={props.submissionError}
          onExit={exitFullscreen}
          inputWrapperRef={inputWrapperRef}
          inputWrapperStyle={inputWrapperCombinedStyle}
          inputPointerEvents={surfacePresentation.input.pointerEvents}
          attachmentSlot={attachmentSlot}
          showFullscreenButton={shouldShowFullscreenControl(
            isCompact,
            readOnly,
            showOverlay,
            renderedLines,
          )}
          onEnter={enterFullscreen}
          overlay={voiceOverlay}
        />
      </View>
    );
  },
);

const styles = StyleSheet.create((theme: Theme) => ({
  container: {
    flexShrink: 1,
    position: "relative",
  },
  fullscreenContainer: {
    flex: 1,
    position: "relative",
  },
  inputWrapper: {
    ...(Platform.OS === "ios" ? { overflow: "hidden" as const } : {}),
    flexShrink: 1,
    flexDirection: "column",
    gap: COMPOSER_ROW_GAP,
    backgroundColor: theme.colors.surface1,
    borderWidth: COMPOSER_BORDER_WIDTH,
    borderColor: theme.colors.border,
    borderRadius: COMPOSER_CORNER_RADIUS,
    paddingTop: COMPOSER_PADDING_TOP,
    paddingBottom: COMPOSER_PADDING_BOTTOM,
    paddingHorizontal: COMPOSER_PADDING_HORIZONTAL,
    ...(isWeb
      ? {
          transitionProperty: "border-color",
          transitionDuration: "200ms",
          transitionTimingFunction: "ease-in-out",
        }
      : {}),
  },
  // Lifts the composer off the chat it sits under on phones.
  inputWrapperCompact: {
    ...theme.shadow.sm,
  },
  // Dotted says "this surface is the same box, but there is nothing to type
  // into it" without swapping the border colour, which reads as an error state.
  inputWrapperReadOnly: {
    borderStyle: "dotted",
  },
  // A neutral step up from the resting `border`, never the accent. There is no hover
  // step: `surface3` is fainter than the resting border in the pure black theme.
  inputWrapperFocused: {
    borderColor: theme.colors.borderFocus,
  },
  fullscreenTextSurface: { flex: 1, minHeight: 0 },
  textInputScrollWrapper: {
    flexShrink: 1,
    position: "relative",
  },
  focusHintText: {
    position: "absolute",
    top: 0,
    right: 0,
    paddingLeft: theme.spacing[2],
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    opacity: 0.5,
  },
  unmeasuredFocusHint: { opacity: 0 },
  // Matches the editor's text so a draft keeps its place when the composer turns read-only.
  readOnlyText: {
    flexShrink: 1,
    width: "100%",
    minHeight: MIN_INPUT_HEIGHT,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.content,
    fontWeight: theme.fontWeight.normal,
    // Native leaves the font's own line box, as the editor does.
    lineHeight: isWeb ? composerLineHeight(theme) : undefined,
  },
  readOnlyTextMonospace: {
    fontFamily: theme.fontFamily.mono,
  },
  hiddenToolbar: { display: "none" },
  // The row keeps a full touch target's height; its disc-sized controls centre in it.
  buttonRow: {
    minHeight: TOOLBAR_CONTROL_HEIGHT,
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  dictationStartError: {
    alignSelf: "flex-end",
    textAlign: "right",
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
  },
  leftButtonGroup: {
    minWidth: 0,
    flexShrink: 1,
    flexGrow: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: TOOLBAR_CONTROL_GAP,
  },
  rightButtonGroup: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: TOOLBAR_CONTROL_GAP,
  },
  // Touch-sized the row's highlights touch, but the disc is always painted, so a pressed neighbour
  // keeps clear of it instead of merging with it.
  trailingDisc: {
    marginLeft: bySizing({ touch: theme.spacing[1.5], pointer: 0 }),
  },
  // Touch-sized the plus is all thin arms, so beside the picker's glyph the same gap reads wider.
  // Its highlight can overlap the picker's: only one control is ever pressed.
  attachButton: {
    ...toolbarSlot(),
    marginRight: bySizing({ touch: -2, pointer: 0 }),
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  attachButtonAnchor: {
    width: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  voiceButton: {
    ...toolbarSlot(),
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
  },
  voiceButtonRecordingDisc: {
    width: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.destructive,
    alignItems: "center",
    justifyContent: "center",
  },
  sendButton: {
    minWidth: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  sendButtonDisc: {
    width: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  sendButtonDiscLabeled: {
    minWidth: TOOLBAR_DISC_SIZE,
    height: TOOLBAR_DISC_SIZE,
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  sendButtonLabel: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.accentForeground,
  },
  iconButtonHovered: {
    backgroundColor: theme.colors.surface2,
  },
  discPressed: {
    opacity: 0.7,
  },
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  overlayContainer: {
    position: "absolute",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    top: 0,
    left: 0,
    width: "100%",
    height: "100%",
    right: 0,
    bottom: 0,
  },
})) as unknown as Record<string, object>;

const ThemedPlus = withUnistyles(Plus);
const ThemedMic = withUnistyles(Mic);
const ThemedMicOff = withUnistyles(MicOff);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedCornerDownLeft = withUnistyles(CornerDownLeft);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

const iconForegroundMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const iconAccentForegroundMapping = (theme: Theme) => ({ color: theme.colors.accentForeground });
