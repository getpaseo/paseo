import { TerminalFind, type TerminalPaneFindHandle } from "@/terminal/find";
import type { TerminalFindResult } from "@/terminal/runtime/terminal-emulator-runtime";
import type { TerminalCharacterWidths } from "@/terminal/character-widths";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Clipboard from "expo-clipboard";
import {
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
} from "react-native";
import Animated, {
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  type SharedValue,
} from "react-native-reanimated";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import KeyboardIcon from "lucide-react-native/icons/keyboard";
import KeyboardOffIcon from "lucide-react-native/icons/keyboard-off";
import type { TerminalKeyInput } from "@getpaseo/protocol/terminal-key-input";
import {
  DEFAULT_TERMINAL_INPUT_MODE_STATE,
  type TerminalInputModeState,
} from "@getpaseo/protocol/terminal-input-mode";
import { useTranslation } from "react-i18next";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { hasSoftwareKeyboard } from "@/keyboard";
import { useKeyboardShift, useKeyboardShiftStyle } from "@/keyboard/shift";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  hasPendingTerminalModifiers,
  resolvePendingModifierDataInput,
} from "@/utils/terminal-keys";
import {
  createTerminalKeyInput,
  dispatchTerminalKeyInput,
  EMPTY_TERMINAL_KEY_MODIFIERS,
  type TerminalKeyModifierState,
} from "@/terminal/runtime/terminal-key-dispatch";
import {
  getTerminalVirtualKeyboardControlId,
  resolveTerminalVirtualKeyboardRows,
  shouldShowTerminalVirtualKeyBar,
  shouldShowTerminalFloatingCopyAction,
  shouldShowTerminalPasteAction,
  type TerminalVirtualKeyboardControl,
} from "@/terminal/runtime/terminal-virtual-keyboard";
import { encodeTerminalPaste, pasteTerminalClipboard } from "@/terminal/runtime/terminal-paste";
import {
  TerminalFilePasteQueue,
  TerminalFileTooLargeError,
  terminalFileFromBase64,
  type TerminalFile,
} from "@/terminal/file-paste";
import { useToast } from "@/contexts/toast-context";
import type { DismissToast } from "@/components/toast-host";
import { FileDropZone } from "@/components/file-drop/file-drop-zone";
import { useFileDrop } from "@/components/file-drop/use-file-drop";
import type { DroppedItem } from "@/components/file-drop/types";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { getDesktopHost } from "@/desktop/host";
import { routeTerminalDrop } from "@/terminal/drop/terminal-file-drop";
import { prepareDroppedPathsForTerminal } from "@/terminal/drop/terminal-path";
import { toErrorMessage } from "@/utils/error-messages";
import {
  EMPTY_FOCUS_CLAIM_STATE,
  EMPTY_PALETTE_SYNC_STATE,
  canRequestFocusClaim,
  reconcileFocusClaim,
  resolveTerminalPaletteSync,
  resolveTerminalResizeClaim,
  settleFocusClaim,
} from "./terminal-pane-focus-claim";
import {
  terminalDefaultColorsFromTheme,
  terminalDefaultColorsKey,
} from "@/utils/terminal-default-colors";
import {
  TerminalStreamController,
  type TerminalStreamControllerStatus,
} from "@/terminal/runtime/terminal-stream-controller";
import { resolveTerminalRestoreOptions } from "@/terminal/runtime/terminal-restore-options";
import { usePanelStore } from "@/stores/panel-store";
import { useTabletopSplit } from "@/window-layout";
import { useBlockMobilePanelOpenGestures } from "@/mobile-panels/provider";
import { useSessionStore } from "@/stores/session-store";
import { toXtermTheme } from "@/utils/to-xterm-theme";
import TerminalEmulator, { type TerminalEmulatorHandle } from "./terminal-emulator";
import { TerminalFloatingCopyAction, TerminalPasteAction } from "./terminal-copy-paste-actions";
import {
  createTerminalResizeDebouncer,
  type TerminalResizeRequest,
} from "./terminal-resize-debouncer";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useKeyboardFocusSurface } from "@/keyboard";
import {
  applyTerminalRendererReadyChange,
  resolveTerminalStreamTarget,
  shouldShowTerminalLoadingOverlay,
  type TerminalRendererReadyChange,
} from "@/utils/terminal-renderer-readiness";
import { useAppSettings } from "@/hooks/use-settings";
import { classifyForResolution, fetchDaemonResolution } from "@/assistant-file-links/resolver";
import type {
  TerminalLocalFileLinkSource,
  TerminalLocalFileLinkTarget,
} from "@/terminal/local-links/terminal-local-link-provider";
import {
  normalizeWorkspaceFileLocation,
  type OpenFileDisposition,
  type WorkspaceFileOpenRequest,
} from "@/workspace/file-open";
import { shouldRouteWorkspaceUrlToProxiedBrowser } from "@/desktop/browser/proxy";
import { openExternalUrl } from "@/utils/open-external-url";

interface TerminalPaneProps {
  serverId: string;
  cwd: string;
  terminalId: string;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  onOpenFileExplorer: () => void;
  onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => void;
  onOpenBrowserUrl?: (url: string) => void;
}

const TERMINAL_REFIT_DELAYS_MS = [0, 48, 144, 320];
const TERMINAL_RESIZE_DEBOUNCE_MS = 100;
const TERMINAL_KEY_BAR_MAX_WIDTH = 880;

const MODIFIER_LABELS = {
  ctrl: "Ctrl",
  shift: "Shift",
  alt: "Alt",
} as const;

const EMPTY_MODIFIERS = EMPTY_TERMINAL_KEY_MODIFIERS;

type ModifierState = TerminalKeyModifierState;

type PendingTerminalInput =
  | {
      type: "data";
      data: string;
    }
  | {
      type: "key";
      input: TerminalKeyInput;
    };

async function readNativeClipboardImage(): Promise<TerminalFile | null> {
  const image = await Clipboard.getImageAsync({ format: "png" });
  if (!image) {
    return null;
  }
  return terminalFileFromBase64({
    fileName: "clipboard.png",
    mimeType: "image/png",
    data: image.data.slice(image.data.indexOf(",") + 1),
  });
}

/** Receives files dropped on the pane's FileDropZone; the pane routes them by host locality. */
function TerminalFileDropSink({ onFiles }: { onFiles: (items: DroppedItem[]) => void }) {
  useFileDrop({ onGenericFiles: onFiles });
  return null;
}

function terminalScopeKey(input: { serverId: string; cwd: string }): string {
  return `${input.serverId}:${input.cwd}`;
}

interface ModifierButtonProps {
  modifier: keyof ModifierState;
  active: boolean;
  onToggle: (modifier: keyof ModifierState) => void;
}

function ModifierButton({ modifier, active, onToggle }: ModifierButtonProps) {
  const handlePress = useCallback(() => onToggle(modifier), [onToggle, modifier]);
  const pressableStyle = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.keyButton,
      active && styles.keyButtonActive,
      (Boolean(hovered) || pressed) && styles.keyButtonHovered,
    ],
    [active],
  );
  const textStyle = useMemo(
    () => [styles.keyButtonText, active && styles.keyButtonTextActive],
    [active],
  );
  const accessibilityState = useMemo(() => ({ selected: active }), [active]);
  return (
    <Pressable
      accessibilityLabel={MODIFIER_LABELS[modifier]}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      testID={`terminal-key-${modifier}`}
      onPress={handlePress}
      style={pressableStyle}
    >
      <Text style={textStyle}>{MODIFIER_LABELS[modifier]}</Text>
    </Pressable>
  );
}

interface VirtualKeyButtonProps {
  id: string;
  label: string;
  keyValue: string;
  onSend: (key: string) => void;
}

function VirtualKeyButton({ id, label, keyValue, onSend }: VirtualKeyButtonProps) {
  const handlePress = useCallback(() => onSend(keyValue), [onSend, keyValue]);
  const pressableStyle = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.keyButton,
      (Boolean(hovered) || pressed) && styles.keyButtonHovered,
    ],
    [],
  );
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      testID={`terminal-key-${id}`}
      onPress={handlePress}
      style={pressableStyle}
    >
      <Text style={styles.keyButtonText}>{label}</Text>
    </Pressable>
  );
}

interface KeyboardToggleButtonProps {
  isKeyboardVisible: boolean;
  iconColor: string;
  onToggle: () => void;
}

function KeyboardToggleButton({
  isKeyboardVisible,
  iconColor,
  onToggle,
}: KeyboardToggleButtonProps) {
  const label = isKeyboardVisible ? "Hide keyboard" : "Show keyboard";
  const Icon = isKeyboardVisible ? KeyboardOffIcon : KeyboardIcon;
  const pressableStyle = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.keyButton,
      (Boolean(hovered) || pressed) && styles.keyButtonHovered,
    ],
    [],
  );

  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      testID="terminal-keyboard-toggle"
      onPress={onToggle}
      style={pressableStyle}
    >
      <Icon color={iconColor} size={16} />
    </Pressable>
  );
}

export function TerminalPane({
  serverId,
  cwd,
  terminalId,
  isWorkspaceFocused,
  isPaneFocused,
  onOpenFileExplorer,
  onOpenWorkspaceFile,
  onOpenBrowserUrl,
}: TerminalPaneProps) {
  const { t } = useTranslation();
  const retainedPanelActive = useRetainedPanelActive();
  const isAppActivelyVisible = useAppActivelyVisible();
  const { theme } = useUnistyles();
  const { settings } = useAppSettings();
  const xtermTheme = useMemo(() => toXtermTheme(theme.colors.terminal), [theme]);
  const {
    foreground: terminalForeground,
    background: terminalBackground,
    cursor: terminalCursor,
  } = theme.colors.terminal;
  const terminalDefaultColors = useMemo(
    () =>
      terminalDefaultColorsFromTheme({
        foreground: terminalForeground,
        background: terminalBackground,
        cursor: terminalCursor,
      }),
    [terminalBackground, terminalCursor, terminalForeground],
  );
  const terminalPaletteKey = useMemo(
    () => terminalDefaultColorsKey(terminalDefaultColors),
    [terminalDefaultColors],
  );
  const terminalFontFamily = useMemo(() => {
    const trimmed = settings.monoFontFamily.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }, [settings.monoFontFamily]);
  const isMobile = useIsCompactFormFactor();
  const showVirtualKeyBar = shouldShowTerminalVirtualKeyBar({
    hasSoftwareKeyboard,
    isCompact: isMobile,
  });
  const [keyBarWidth, setKeyBarWidth] = useState(0);
  const virtualKeyboardRows = resolveTerminalVirtualKeyboardRows({
    isCompact: isMobile,
    availableWidth: keyBarWidth,
  });
  const mobileView = usePanelStore((state) => state.mobilePanel.target);
  const showMobileAgentList = usePanelStore((state) => state.showMobileAgentList);
  const swipeGesturesEnabled = isMobile;
  const keyboardPaddingEnabled = hasSoftwareKeyboard || isMobile;
  const { shift: keyboardShift, style: keyboardPaddingStyle } = useKeyboardShiftStyle({
    mode: "padding",
    enabled: keyboardPaddingEnabled,
  });
  const tabletop = useTerminalTabletop({
    showVirtualKeyBar,
    keyboardPaddingEnabled,
    keyboardShift,
  });
  const [keyboardInset, setKeyboardInset] = useState(0);
  const [isKeyboardVisible, setIsKeyboardVisible] = useState(false);

  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isTerminalPresented = retainedPanelActive && isWorkspaceFocused;
  const supportsTerminalRestoreModes = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.["terminal-restore-modes"] === true,
  );
  const supportsTerminalInputModeReplay = useSessionStore(
    (state) =>
      state.sessions[serverId]?.serverInfo?.features?.["terminal-input-mode-replay"] === true,
  );
  const supportsTerminalSizeOwnership = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.["terminal-size-ownership"] === true,
  );
  const supportsTerminalPaletteOwnership = useSessionStore(
    (state) =>
      state.sessions[serverId]?.serverInfo?.features?.["terminal-palette-ownership"] === true,
  );
  const characterWidths: TerminalCharacterWidths = useSessionStore((state) =>
    state.sessions[serverId]?.serverInfo?.features?.["terminal-grapheme-widths"] === true
      ? "graphemes"
      : "legacy",
  );
  const setFocusedTerminalId = useSessionStore((state) => state.setFocusedTerminalId);

  const scopeKey = useMemo(() => terminalScopeKey({ serverId, cwd }), [serverId, cwd]);
  const terminalStreamKey = useMemo(() => `${scopeKey}:${terminalId}`, [scopeKey, terminalId]);
  // Keep the latest measured size for whichever client currently owns the pane,
  // but only dedupe resizes that this specific client has already pushed.
  const measuredTerminalSizeRef = useRef<{ rows: number; cols: number } | null>(null);
  const lastSentTerminalSizeRef = useRef<{ rows: number; cols: number } | null>(null);
  const streamControllerRef = useRef<TerminalStreamController | null>(null);
  const [isAttaching, setIsAttaching] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [rendererReadyStreamKey, setRendererReadyStreamKey] = useState<string | null>(null);
  const [modifiers, setModifiers] = useState<ModifierState>(EMPTY_MODIFIERS);
  const [hasSelection, setHasSelection] = useState(false);
  const [hasClipboardText, setHasClipboardText] = useState(false);
  const [hasClipboardImage, setHasClipboardImage] = useState(false);
  const [isKeyboardToggleVisible, setIsKeyboardToggleVisible] = useState(false);
  const [focusRequestToken, setFocusRequestToken] = useState(0);
  const [resizeRequestToken, setResizeRequestToken] = useState(0);
  const toast = useToast();
  const dismissUploadingToastRef = useRef<DismissToast | null>(null);
  const showFileUploading = useStableEvent((uploading: boolean) => {
    dismissUploadingToastRef.current?.();
    dismissUploadingToastRef.current = uploading
      ? toast.show(t("workspace.terminal.uploadingFile"), {
          durationMs: null,
          testID: "terminal-file-uploading",
        })
      : null;
  });
  const reportFileUploaded = useStableEvent(() => {
    toast.show(t("workspace.terminal.fileUploaded"), { variant: "success" });
  });
  const reportFilePasteFailure = useStableEvent((error: unknown) => {
    const reason =
      error instanceof TerminalFileTooLargeError
        ? t("composer.errors.fileTooLarge", { size: "50MB", fileName: error.fileName })
        : toErrorMessage(error);
    toast.error(t("workspace.terminal.pasteFileFailed", { reason }));
  });
  const [filePastes] = useState(
    () =>
      new TerminalFilePasteQueue({
        onUploadingChange: showFileUploading,
        onUploaded: reportFileUploaded,
        onFailure: reportFilePasteFailure,
      }),
  );
  useEffect(() => () => void filePastes.cancel(), [filePastes, terminalStreamKey]);
  useEffect(() => {
    if (!isConnected && filePastes.cancel()) {
      reportFilePasteFailure(new Error(t("workspace.terminal.hostDisconnected")));
    }
  }, [filePastes, isConnected, reportFilePasteFailure, t]);
  // Only the desktop app's own daemon can read files on this machine by path.
  const isLocalHost = useIsLocalDaemon(serverId);
  useBlockMobilePanelOpenGestures(isMobile && isWorkspaceFocused && isPaneFocused && hasSelection);
  const emulatorRef = useRef<TerminalEmulatorHandle>(null);
  const findRef = useRef<TerminalPaneFindHandle>(null);
  const handleFindRequest = useCallback(() => findRef.current?.open(), []);
  const handleFindResult = useCallback(
    (result: TerminalFindResult) => findRef.current?.update(result),
    [],
  );
  const terminalIdRef = useRef<string>(terminalId);
  const terminalPresentedRef = useRef(isTerminalPresented);
  terminalPresentedRef.current = isTerminalPresented;
  const inputModeRef = useRef<TerminalInputModeState>(DEFAULT_TERMINAL_INPUT_MODE_STATE);
  const pendingTerminalInputRef = useRef<PendingTerminalInput[]>([]);
  const keyboardRefitTimeoutsRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const lastAutoFocusKeyRef = useRef<string | null>(null);
  const paneFocusResizeClaimRef = useRef(EMPTY_FOCUS_CLAIM_STATE);
  const panePaletteSyncRef = useRef(EMPTY_PALETTE_SYNC_STATE);

  useEffect(() => {
    terminalIdRef.current = terminalId;
    inputModeRef.current = DEFAULT_TERMINAL_INPUT_MODE_STATE;
    setHasSelection(false);
  }, [terminalId]);

  const refreshClipboardAvailability = useCallback(async () => {
    if (!showVirtualKeyBar) {
      setHasClipboardText(false);
      return;
    }
    try {
      const [hasText, hasImage] = await Promise.all([
        Clipboard.hasStringAsync(),
        Clipboard.hasImageAsync(),
      ]);
      setHasClipboardText(hasText);
      setHasClipboardImage(hasImage);
    } catch {
      setHasClipboardText(false);
      setHasClipboardImage(false);
    }
  }, [showVirtualKeyBar]);

  useEffect(() => {
    void refreshClipboardAvailability();
  }, [refreshClipboardAvailability, isAppActivelyVisible]);

  useEffect(() => {
    void refreshClipboardAvailability();
  }, [keyboardInset, refreshClipboardAvailability]);

  useEffect(() => {
    setIsKeyboardToggleVisible(isKeyboardVisible);
  }, [isKeyboardVisible]);

  const handleSelectionChange = useCallback((nextHasSelection: boolean) => {
    setHasSelection(nextHasSelection);
  }, []);

  const requestTerminalFocus = useCallback(() => {
    setFocusRequestToken((current) => current + 1);
  }, []);
  const requestTerminalReflow = useCallback(() => {
    setResizeRequestToken((current) => current + 1);
  }, []);
  useEffect(() => {
    if (!isMobile || !isWorkspaceFocused || mobileView === "agent") {
      return;
    }
    emulatorRef.current?.blur();
  }, [isMobile, isWorkspaceFocused, mobileView]);
  const handleRendererReadyChange = useCallback(
    (change: TerminalRendererReadyChange) => {
      if (!change.isReady && change.streamKey === terminalStreamKey) findRef.current?.reset();
      setRendererReadyStreamKey((current) => applyTerminalRendererReadyChange(current, change));
    },
    [terminalStreamKey],
  );

  useEffect(() => {
    if (isMobile || !isPaneFocused || !terminalId) {
      lastAutoFocusKeyRef.current = null;
      return;
    }
    if (!isWorkspaceFocused) {
      return;
    }
    const focusKey = `${scopeKey}:${terminalId}`;
    if (lastAutoFocusKeyRef.current !== focusKey) {
      lastAutoFocusKeyRef.current = focusKey;
      requestTerminalFocus();
    }
  }, [isMobile, isPaneFocused, isWorkspaceFocused, requestTerminalFocus, scopeKey, terminalId]);

  useKeyboardFocusSurface("terminal", isTerminalPresented && isPaneFocused && terminalId != null);

  useEffect(() => {
    const canRequest = canRequestFocusClaim({
      isWorkspaceFocused: isTerminalPresented,
      isPaneFocused,
      isAppActivelyVisible,
      isClientReady: client !== null,
      isConnected,
      isRendererReady: rendererReadyStreamKey === terminalStreamKey,
    });
    const step = reconcileFocusClaim(paneFocusResizeClaimRef.current, {
      key: !isPaneFocused || !terminalId ? null : `${scopeKey}:${terminalId}`,
      canRequest,
    });
    paneFocusResizeClaimRef.current = step.state;
    if (step.shouldRequest) {
      lastSentTerminalSizeRef.current = null;
      requestTerminalReflow();
      emulatorRef.current?.claimSize();
    }
  }, [
    client,
    isAppActivelyVisible,
    isConnected,
    isPaneFocused,
    isTerminalPresented,
    rendererReadyStreamKey,
    requestTerminalReflow,
    scopeKey,
    terminalId,
    terminalStreamKey,
  ]);

  const syncTerminalPalette = useStableEvent((options?: { forceClaim?: boolean }) => {
    const step = resolveTerminalPaletteSync(panePaletteSyncRef.current, {
      terminalKey: terminalId ? `${scopeKey}:${terminalId}` : null,
      paletteKey: terminalPaletteKey,
      forceClaim: options?.forceClaim,
      supportsTerminalPaletteOwnership,
      readiness: {
        isWorkspaceFocused: isTerminalPresented,
        isPaneFocused,
        isAppActivelyVisible,
        isClientReady: client !== null,
        isConnected,
      },
    });
    panePaletteSyncRef.current = step.state;
    if (step.shouldSend && client && terminalId) {
      client.sendTerminalInput(terminalId, {
        type: "palette",
        defaultColors: terminalDefaultColors,
        intent: step.intent,
      });
    }
  });

  useEffect(() => {
    syncTerminalPalette();
  }, [
    client,
    isAppActivelyVisible,
    isConnected,
    isPaneFocused,
    isTerminalPresented,
    scopeKey,
    supportsTerminalPaletteOwnership,
    syncTerminalPalette,
    terminalId,
    terminalPaletteKey,
  ]);

  const handleTerminalFocus = useCallback(() => {
    if (isWorkspaceFocused && isPaneFocused) {
      setFocusedTerminalId(serverId, terminalId);
    }
    lastSentTerminalSizeRef.current = null;
    syncTerminalPalette({ forceClaim: true });
    requestTerminalReflow();
    emulatorRef.current?.claimSize();
  }, [
    isPaneFocused,
    isWorkspaceFocused,
    requestTerminalReflow,
    serverId,
    setFocusedTerminalId,
    syncTerminalPalette,
    terminalId,
  ]);

  const clearKeyboardRefitTimeouts = useCallback(() => {
    if (keyboardRefitTimeoutsRef.current.length === 0) {
      return;
    }
    for (const handle of keyboardRefitTimeoutsRef.current) {
      clearTimeout(handle);
    }
    keyboardRefitTimeoutsRef.current = [];
  }, []);

  const pulseKeyboardRefits = useCallback(() => {
    clearKeyboardRefitTimeouts();
    requestTerminalReflow();
    keyboardRefitTimeoutsRef.current = TERMINAL_REFIT_DELAYS_MS.map((delayMs, index) =>
      setTimeout(() => {
        requestTerminalReflow();
        if (index === TERMINAL_REFIT_DELAYS_MS.length - 1) {
          emulatorRef.current?.claimSize();
        }
      }, delayMs),
    );
  }, [clearKeyboardRefitTimeouts, requestTerminalReflow]);

  const handleKeyboardChange = useCallback(
    (nextShift: number) => {
      setKeyboardInset(hasSoftwareKeyboard || isMobile ? nextShift : 0);
      setIsKeyboardVisible(nextShift > 0);
      pulseKeyboardRefits();
    },
    [isMobile, pulseKeyboardRefits],
  );

  useEffect(() => {
    return () => clearKeyboardRefitTimeouts();
  }, [clearKeyboardRefitTimeouts]);

  useAnimatedReaction(
    () => Math.round(keyboardShift.value),
    (next, prev) => {
      if (next === prev) {
        return;
      }
      runOnJS(handleKeyboardChange)(next);
    },
    [handleKeyboardChange],
  );

  const handleStreamExit = useStableEvent((exitedTerminalId: string) => {
    if (terminalIdRef.current === exitedTerminalId) emulatorRef.current?.clear();
    setModifiers({ ...EMPTY_MODIFIERS });
  });

  useEffect(() => {
    measuredTerminalSizeRef.current = null;
    lastSentTerminalSizeRef.current = null;
  }, [scopeKey]);

  const handleStreamControllerStatus = useCallback((status: TerminalStreamControllerStatus) => {
    setIsAttaching(status.isAttaching);
    setStreamError(status.error);
  }, []);

  const getPreferredStreamSize = useStableEvent(() => {
    if (
      !canRequestFocusClaim({
        isWorkspaceFocused: terminalPresentedRef.current,
        isPaneFocused,
        isAppActivelyVisible,
        isClientReady: client !== null,
        isConnected,
        isRendererReady: rendererReadyStreamKey === terminalStreamKey,
      })
    ) {
      return null;
    }
    return measuredTerminalSizeRef.current;
  });

  const handleStreamOutput = useStableEvent(
    ({ terminalId: outputTerminalId, data }: { terminalId: string; data: Uint8Array }) => {
      if (terminalIdRef.current !== outputTerminalId) {
        return;
      }
      emulatorRef.current?.writeOutput(data);
    },
  );

  const getStreamRestoreOptions = useStableEvent(() =>
    resolveTerminalRestoreOptions({
      supportsTerminalRestoreModes,
      scrollbackLines: settings.terminalScrollbackLines,
      canClaimSize: canRequestFocusClaim({
        isWorkspaceFocused: terminalPresentedRef.current,
        isPaneFocused,
        isAppActivelyVisible,
        isClientReady: client !== null,
        isConnected,
        isRendererReady: rendererReadyStreamKey === terminalStreamKey,
      }),
      size: measuredTerminalSizeRef.current,
    }),
  );

  useEffect(() => {
    streamControllerRef.current?.dispose();
    streamControllerRef.current = null;
    setIsAttaching(false);
    setStreamError(null);

    if (!client || !isConnected) {
      return;
    }

    const controller = new TerminalStreamController({
      client,
      getPreferredSize: getPreferredStreamSize,
      onOutput: handleStreamOutput,
      onReplay: ({ terminalId: id, replay }) => {
        if (terminalIdRef.current === id) emulatorRef.current?.replay(replay);
      },
      onExit: handleStreamExit,
      getRestoreOptions: getStreamRestoreOptions,
      onStatusChange: handleStreamControllerStatus,
    });

    streamControllerRef.current = controller;

    return () => {
      controller.dispose();
      if (streamControllerRef.current === controller) {
        streamControllerRef.current = null;
      }
    };
  }, [
    client,
    getPreferredStreamSize,
    getStreamRestoreOptions,
    handleStreamControllerStatus,
    handleStreamOutput,
    handleStreamExit,
    isConnected,
  ]);

  useEffect(() => {
    pendingTerminalInputRef.current = [];
    const nextTerminalId = resolveTerminalStreamTarget({
      terminalId,
      terminalStreamKey,
      rendererReadyStreamKey,
      isWorkspaceFocused,
    });
    streamControllerRef.current?.setTerminal({
      terminalId: nextTerminalId,
    });
  }, [
    client,
    isConnected,
    isWorkspaceFocused,
    rendererReadyStreamKey,
    terminalId,
    terminalStreamKey,
  ]);

  const enqueuePendingTerminalInput = useCallback((entry: PendingTerminalInput) => {
    const queue = pendingTerminalInputRef.current;
    queue.push(entry);
    if (queue.length > 512) {
      queue.splice(0, queue.length - 512);
    }
  }, []);

  const dispatchTerminalInputEntry = useCallback(
    (entry: PendingTerminalInput): boolean => {
      if (!client) {
        return false;
      }

      const currentTerminalId = terminalIdRef.current;
      if (!currentTerminalId) {
        return false;
      }

      if (entry.type === "data") {
        client.sendTerminalInput(currentTerminalId, {
          type: "input",
          data: entry.data,
        });
        return true;
      }

      dispatchTerminalKeyInput({
        keyInput: entry.input,
        inputMode: inputModeRef.current,
        sendData: (data) =>
          client.sendTerminalInput(currentTerminalId, {
            type: "input",
            data,
          }),
      });
      return true;
    },
    [client],
  );

  const flushPendingTerminalInput = useCallback(() => {
    const queue = pendingTerminalInputRef.current;
    if (queue.length === 0) {
      return;
    }

    let sentCount = 0;
    while (sentCount < queue.length) {
      const entry = queue[sentCount];
      if (!entry) {
        break;
      }
      if (!dispatchTerminalInputEntry(entry)) {
        break;
      }
      sentCount += 1;
    }

    if (sentCount > 0) {
      queue.splice(0, sentCount);
    }
  }, [dispatchTerminalInputEntry]);

  useEffect(() => {
    if (!isAttaching && !streamError) {
      flushPendingTerminalInput();
    }
  }, [flushPendingTerminalInput, isAttaching, streamError]);

  const clearPendingModifiers = useCallback(() => {
    setModifiers({ ...EMPTY_MODIFIERS });
  }, []);

  const sendTerminalKey = useCallback(
    (input: {
      key: string;
      ctrl: boolean;
      shift: boolean;
      alt: boolean;
      meta?: boolean;
    }): boolean => {
      if (input.ctrl && input.key.toLowerCase() === "c") {
        filePastes.cancel();
      }
      if (!client || !terminalIdRef.current) {
        enqueuePendingTerminalInput({
          type: "key",
          input: {
            ...createTerminalKeyInput({
              key: input.key,
              modifiers: {
                ctrl: input.ctrl,
                shift: input.shift,
                alt: input.alt,
              },
              meta: input.meta,
            }),
          },
        });
        return true;
      }

      const pendingEntry: PendingTerminalInput = {
        type: "key",
        input: createTerminalKeyInput({
          key: input.key,
          modifiers: {
            ctrl: input.ctrl,
            shift: input.shift,
            alt: input.alt,
          },
          meta: input.meta,
        }),
      };
      if (!dispatchTerminalInputEntry(pendingEntry)) {
        enqueuePendingTerminalInput(pendingEntry);
      }
      return true;
    },
    [client, dispatchTerminalInputEntry, enqueuePendingTerminalInput, filePastes],
  );

  const handleTerminalData = useCallback(
    async (data: string) => {
      if (data.length === 0) {
        return;
      }
      // Ctrl+C abandons file pastes that have not landed yet.
      if (data.includes("\x03")) {
        filePastes.cancel();
      }

      if (hasPendingTerminalModifiers(modifiers)) {
        const pendingResolution = resolvePendingModifierDataInput({
          data,
          pendingModifiers: modifiers,
        });
        if (pendingResolution.mode === "key") {
          if (
            sendTerminalKey({
              key: pendingResolution.key,
              ctrl: modifiers.ctrl,
              shift: modifiers.shift,
              alt: modifiers.alt,
              meta: false,
            })
          ) {
            clearPendingModifiers();
            return;
          }
        }

        if (pendingResolution.clearPendingModifiers) {
          clearPendingModifiers();
        }
      }

      if (!client || !terminalIdRef.current) {
        enqueuePendingTerminalInput({
          type: "data",
          data,
        });
        return;
      }
      const pendingEntry: PendingTerminalInput = {
        type: "data",
        data,
      };
      if (!dispatchTerminalInputEntry(pendingEntry)) {
        enqueuePendingTerminalInput(pendingEntry);
      }
    },
    [
      clearPendingModifiers,
      client,
      dispatchTerminalInputEntry,
      filePastes,
      modifiers,
      sendTerminalKey,
      enqueuePendingTerminalInput,
    ],
  );

  const pasteTerminalText = useStableEvent((text: string) => {
    const entry: PendingTerminalInput = {
      type: "data",
      data: encodeTerminalPaste({
        text,
        bracketedPaste: inputModeRef.current.bracketedPaste ?? false,
      }),
    };
    if (!dispatchTerminalInputEntry(entry)) {
      enqueuePendingTerminalInput(entry);
    }
  });

  const handleFilePaste = useStableEvent((file: Promise<TerminalFile | null>) => {
    filePastes.add(file, {
      upload: async (upload) => {
        if (!client || !isConnected) {
          throw new Error(t("workspace.terminal.hostDisconnected"));
        }
        const response = await client.uploadFile(upload);
        if (!response.file) {
          throw new Error(response.error ?? "Upload failed");
        }
        return response.file.path;
      },
      paste: pasteTerminalText,
    });
  });

  const handleDroppedFiles = useStableEvent((items: DroppedItem[]) => {
    const bridge = getDesktopHost();
    const paths: string[] = [];
    for (const item of items) {
      const delivery = routeTerminalDrop(item, { hostIsLocal: isLocalHost, bridge });
      if (delivery.kind === "path") {
        paths.push(delivery.path);
      } else {
        handleFilePaste(delivery.read());
      }
    }
    if (paths.length > 0) {
      pasteTerminalText(prepareDroppedPathsForTerminal(paths));
    }
    requestTerminalFocus();
  });

  const sendTerminalResize = useStableEvent((input: TerminalResizeRequest) => {
    const nextSize = { rows: input.rows, cols: input.cols };
    const claim = resolveTerminalResizeClaim({
      size: nextSize,
      previousSentSize: lastSentTerminalSizeRef.current,
      shouldClaim: input.shouldClaim,
      forceClaim: input.forceClaim ?? false,
      supportsTerminalSizeOwnership,
      readiness: {
        isWorkspaceFocused: isTerminalPresented,
        isPaneFocused,
        isAppActivelyVisible,
        isClientReady: client !== null,
        isConnected,
        isRendererReady: rendererReadyStreamKey === terminalStreamKey,
      },
    });
    let sent = false;
    if (client && terminalId && claim.shouldSend) {
      lastSentTerminalSizeRef.current = nextSize;
      client.sendTerminalInput(terminalId, {
        type: "resize",
        rows: input.rows,
        cols: input.cols,
        intent: claim.intent,
      });
      sent = true;
    }
    const requestedKey = paneFocusResizeClaimRef.current.requestedKey;
    if (requestedKey && claim.intent === "claim") {
      paneFocusResizeClaimRef.current = settleFocusClaim(paneFocusResizeClaimRef.current, {
        key: requestedKey,
        sent,
      });
    }
  });

  const terminalResizeDebouncer = useMemo(
    () =>
      createTerminalResizeDebouncer({
        delayMs: TERMINAL_RESIZE_DEBOUNCE_MS,
        emit: sendTerminalResize,
      }),
    [sendTerminalResize],
  );

  useEffect(
    () => () => terminalResizeDebouncer.cancel(),
    [terminalResizeDebouncer, terminalStreamKey],
  );

  const handleTerminalResize = useStableEvent((input: TerminalResizeRequest) => {
    if (input.rows <= 0 || input.cols <= 0) {
      return;
    }
    const nextResize = {
      ...input,
      rows: Math.floor(input.rows),
      cols: Math.floor(input.cols),
    };
    measuredTerminalSizeRef.current = { rows: nextResize.rows, cols: nextResize.cols };
    terminalResizeDebouncer.schedule(nextResize);
  });

  const handleTerminalKey = useCallback(
    async (input: { key: string; ctrl: boolean; shift: boolean; alt: boolean; meta: boolean }) => {
      sendTerminalKey(input);
    },
    [sendTerminalKey],
  );

  const handlePendingModifiersConsumed = useCallback(() => {
    clearPendingModifiers();
  }, [clearPendingModifiers]);

  const handleTerminalPaste = useCallback(() => {
    requestTerminalReflow();
    const image = pasteTerminalClipboard({
      clipboard: { readText: () => Clipboard.getStringAsync() },
      terminal: { paste: (text) => emulatorRef.current?.paste(text) },
    })
      .catch(() => false)
      .then((pastedText) => (pastedText ? null : readNativeClipboardImage()));
    handleFilePaste(image);
    void image.catch(() => null).then(() => refreshClipboardAvailability());
  }, [handleFilePaste, requestTerminalReflow, refreshClipboardAvailability]);

  const handleTerminalCopy = useCallback(() => {
    void emulatorRef.current
      ?.copySelection({
        writeText: async (text: string) => {
          await Clipboard.setStringAsync(text);
        },
      })
      .then(() => refreshClipboardAvailability());
  }, [refreshClipboardAvailability]);

  const handleKeyboardToggle = useCallback(() => {
    if (isKeyboardToggleVisible) {
      setIsKeyboardToggleVisible(false);
      emulatorRef.current?.blur();
      requestTerminalReflow();
      return;
    }

    setIsKeyboardToggleVisible(true);
    emulatorRef.current?.showKeyboard();
    requestTerminalReflow();
  }, [isKeyboardToggleVisible, requestTerminalReflow]);

  const handleInputModeChange = useCallback((state: TerminalInputModeState) => {
    inputModeRef.current = state;
  }, []);
  const handleResolveLocalFileLink = useCallback(
    async (source: TerminalLocalFileLinkSource): Promise<TerminalLocalFileLinkTarget | null> => {
      const resolution = classifyForResolution(
        { href: source.text, text: source.text, sourceType: "inline-code" },
        { workspaceRoot: cwd },
      );
      if (resolution.kind === "resolved") {
        return resolution.value.kind === "file" ? resolution.value.target : null;
      }
      if (!client) {
        return null;
      }
      try {
        return await fetchDaemonResolution({
          ambiguousQuery: resolution.ambiguousQuery,
          token: resolution.token,
          target: resolution.target,
          workspaceRoot: cwd,
          getDirectorySuggestions: (input) => client.getDirectorySuggestions(input),
        });
      } catch {
        return null;
      }
    },
    [client, cwd],
  );
  const handleOpenLocalFileLink = useCallback(
    (target: TerminalLocalFileLinkTarget, disposition: OpenFileDisposition) => {
      const location = normalizeWorkspaceFileLocation(target);
      if (!location) {
        return;
      }
      onOpenWorkspaceFile({ location, disposition });
    },
    [onOpenWorkspaceFile],
  );

  const toggleModifier = useCallback(
    (modifier: keyof ModifierState) => {
      setModifiers((current) => ({ ...current, [modifier]: !current[modifier] }));
      requestTerminalFocus();
      requestTerminalReflow();
    },
    [requestTerminalFocus, requestTerminalReflow],
  );

  const sendVirtualKey = useCallback(
    (key: string) => {
      sendTerminalKey({
        key,
        ctrl: modifiers.ctrl,
        shift: modifiers.shift,
        alt: modifiers.alt,
        meta: false,
      });
      clearPendingModifiers();
      requestTerminalFocus();
      requestTerminalReflow();
    },
    [
      clearPendingModifiers,
      modifiers.alt,
      modifiers.ctrl,
      modifiers.shift,
      requestTerminalFocus,
      requestTerminalReflow,
      sendTerminalKey,
    ],
  );

  const containerStyle = useMemo(
    () => [styles.container, keyboardPaddingStyle],
    [keyboardPaddingStyle],
  );

  const handleKeyBarLayout = useCallback((event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (width > 0) setKeyBarWidth(width);
  }, []);

  const handleSwipeRight = useCallback(() => {
    if (!swipeGesturesEnabled) return;
    emulatorRef.current?.blur();
    showMobileAgentList();
  }, [swipeGesturesEnabled, showMobileAgentList]);

  const handleSwipeLeft = useCallback(() => {
    if (!swipeGesturesEnabled) return;
    emulatorRef.current?.blur();
    onOpenFileExplorer();
  }, [swipeGesturesEnabled, onOpenFileExplorer]);
  const showPasteAction = shouldShowTerminalPasteAction({ hasSoftwareKeyboard });
  const showFloatingCopyAction = shouldShowTerminalFloatingCopyAction({
    hasSelection,
    hasSoftwareKeyboard,
  });
  const keyboardToggleIconColor = theme.colors.foregroundMuted;

  const renderVirtualKeyboardControl = (control: TerminalVirtualKeyboardControl) => {
    const controlId = getTerminalVirtualKeyboardControlId(control);
    switch (control.type) {
      case "key":
        return (
          <VirtualKeyButton
            key={controlId}
            id={control.button.id}
            label={control.button.label}
            keyValue={control.button.key}
            onSend={sendVirtualKey}
          />
        );
      case "modifier":
        return (
          <ModifierButton
            key={controlId}
            modifier={control.modifier}
            active={modifiers[control.modifier]}
            onToggle={toggleModifier}
          />
        );
      case "paste":
        return showPasteAction ? (
          <TerminalPasteAction
            key={controlId}
            hasClipboardContent={hasClipboardText || hasClipboardImage}
            onPaste={handleTerminalPaste}
          />
        ) : null;
      case "keyboardToggle":
        return (
          <KeyboardToggleButton
            key={controlId}
            iconColor={keyboardToggleIconColor}
            isKeyboardVisible={isKeyboardToggleVisible}
            onToggle={handleKeyboardToggle}
          />
        );
    }
  };
  const showLoadingOverlay = shouldShowTerminalLoadingOverlay({
    isWorkspaceFocused: isTerminalPresented,
    hasStreamError: Boolean(streamError),
    isAttaching,
    rendererReadyStreamKey,
    terminalStreamKey,
  });

  const handleOpenExternalUrl = useCallback(
    async (url: string) => {
      if (onOpenBrowserUrl && shouldRouteWorkspaceUrlToProxiedBrowser({ serverId, url })) {
        onOpenBrowserUrl(url);
        return;
      }
      await openExternalUrl(url);
    },
    [onOpenBrowserUrl, serverId],
  );

  if (!client || !isConnected) {
    return (
      <View style={styles.centerState}>
        <Text style={styles.stateText}>{t("workspace.terminal.hostDisconnected")}</Text>
      </View>
    );
  }

  return (
    <Animated.View
      ref={tabletop.surfaceRef}
      onLayout={tabletop.onSurfaceLayout}
      style={containerStyle}
    >
      <FileDropZone style={styles.outputContainer}>
        <TerminalFileDropSink onFiles={handleDroppedFiles} />
        <View style={styles.terminalGestureContainer}>
          <TerminalEmulator
            ref={emulatorRef}
            dom={TERMINAL_EMULATOR_DOM_PROPS}
            streamKey={terminalStreamKey}
            supportsTerminalInputModeReplay={supportsTerminalInputModeReplay}
            characterWidths={characterWidths}
            testId="terminal-surface"
            xtermTheme={xtermTheme}
            scrollbackLines={settings.terminalScrollbackLines}
            fontFamily={terminalFontFamily}
            fontSize={settings.codeFontSize}
            keyboardInset={keyboardInset}
            isKeyboardVisible={isKeyboardVisible}
            swipeGesturesEnabled={swipeGesturesEnabled}
            onRendererReadyChange={handleRendererReadyChange}
            onSwipeRight={handleSwipeRight}
            onSwipeLeft={handleSwipeLeft}
            onFindRequest={handleFindRequest}
            onFindResult={handleFindResult}
            onInput={handleTerminalData}
            onFocus={handleTerminalFocus}
            onResize={handleTerminalResize}
            onTerminalKey={handleTerminalKey}
            onFilePaste={handleFilePaste}
            onInputModeChange={handleInputModeChange}
            onSelectionChange={handleSelectionChange}
            onResolveLocalFileLink={handleResolveLocalFileLink}
            onOpenLocalFileLink={handleOpenLocalFileLink}
            onOpenExternalUrl={handleOpenExternalUrl}
            onPendingModifiersConsumed={handlePendingModifiersConsumed}
            pendingModifiers={modifiers}
            focusRequestToken={focusRequestToken}
            resizeRequestToken={resizeRequestToken}
          />
        </View>

        <TerminalFind
          key={terminalStreamKey}
          ref={findRef}
          terminal={emulatorRef}
          active={
            isTerminalPresented && isPaneFocused && rendererReadyStreamKey === terminalStreamKey
          }
          focusTerminal={requestTerminalFocus}
        />

        {showLoadingOverlay ? (
          <View style={styles.attachOverlay} pointerEvents="none" testID="terminal-attach-loading">
            <LoadingSpinner size="small" color={theme.colors.foregroundMuted} />
          </View>
        ) : null}

        {showFloatingCopyAction ? (
          <View pointerEvents="box-none" style={styles.floatingCopyContainer}>
            <TerminalFloatingCopyAction hasSelection={hasSelection} onCopy={handleTerminalCopy} />
          </View>
        ) : null}
      </FileDropZone>

      {streamError ? (
        <View style={styles.errorRow}>
          <Text style={styles.statusError} numberOfLines={2}>
            {streamError}
          </Text>
        </View>
      ) : null}

      <TerminalTabletopFold active={tabletop.active} style={tabletop.foldStyle} />

      {showVirtualKeyBar ? (
        <View
          style={styles.keyboardContainer}
          onLayout={tabletop.onKeyBarLayout}
          testID="terminal-virtual-keyboard"
        >
          <View
            style={styles.keyboardRows}
            onLayout={handleKeyBarLayout}
            testID={
              hasSoftwareKeyboard && !isMobile ? "terminal-virtual-keyboard-native-wide" : undefined
            }
          >
            {virtualKeyboardRows.map((row) => (
              <View
                key={row.map(getTerminalVirtualKeyboardControlId).join(":")}
                style={styles.keyboardRow}
              >
                {row.map(renderVirtualKeyboardControl)}
              </View>
            ))}
          </View>
        </View>
      ) : null}

      <TerminalTabletopDeck
        active={tabletop.active}
        style={tabletop.deckSpaceStyle}
        onPress={requestTerminalFocus}
      />
    </Animated.View>
  );
}

/**
 * Folded like a laptop, the output stays above the fold and the key bar rests below it. The deck
 * under the key bar is where the keyboard opens, so the output keeps its rows until the keyboard
 * is taller than that space. A keyboard that will not fit under the key bar would leave the key
 * bar on the crease, so the key bar moves above the fold for as long as that keyboard is open.
 */
function useTerminalTabletop(input: {
  showVirtualKeyBar: boolean;
  keyboardPaddingEnabled: boolean;
  keyboardShift: SharedValue<number>;
}) {
  const { showVirtualKeyBar, keyboardPaddingEnabled, keyboardShift } = input;
  const { bottomInset, layoutShift } = useKeyboardShift();
  const surface = useTabletopSplit();
  const [keyBarHeight, setKeyBarHeight] = useState(0);
  const onKeyBarLayout = useCallback((event: LayoutChangeEvent) => {
    setKeyBarHeight(event.nativeEvent.layout.height);
  }, []);
  const gap = surface.split?.gap ?? 0;
  const deckHeight = surface.split?.deckHeight ?? 0;
  const controlsHeight = showVirtualKeyBar ? keyBarHeight : 0;
  // `layoutShift` only changes when the keyboard starts or stops moving, so the key bar picks a
  // side of the fold once per motion instead of jumping across it mid-animation.
  const keyBarFitsBelow = useDerivedValue(() => {
    const settledPadding = keyboardPaddingEnabled ? bottomInset.value + layoutShift.value : 0;
    return deckHeight - controlsHeight - settledPadding >= 0;
  }, [controlsHeight, deckHeight, keyboardPaddingEnabled]);
  const foldStyle = useAnimatedStyle(() => ({ height: keyBarFitsBelow.value ? gap : 0 }), [gap]);
  const deckSpaceStyle = useAnimatedStyle(() => {
    const keyboardPadding = keyboardPaddingEnabled ? bottomInset.value + keyboardShift.value : 0;
    const below = keyBarFitsBelow.value ? deckHeight - controlsHeight : deckHeight + gap;
    return { height: Math.max(0, below - keyboardPadding) };
  }, [controlsHeight, deckHeight, gap, keyboardPaddingEnabled]);
  return {
    active: surface.split !== null,
    surfaceRef: surface.ref,
    onSurfaceLayout: surface.onLayout,
    onKeyBarLayout,
    foldStyle,
    deckSpaceStyle,
  };
}

function TerminalTabletopFold({
  active,
  style,
}: {
  active: boolean;
  style: ReturnType<typeof useAnimatedStyle>;
}) {
  return active ? <Animated.View style={style} testID="terminal-tabletop-fold" /> : null;
}

// Plain style: these views mount and unmount as the fold changes, which also changes the window
// size; Unistyles-registered nodes do not belong in that commit.
const TABLETOP_DECK_TARGET_STYLE = { flex: 1 } as const;

function TerminalTabletopDeck({
  active,
  style,
  onPress,
}: {
  active: boolean;
  style: ReturnType<typeof useAnimatedStyle>;
  onPress: () => void;
}) {
  if (!active) return null;
  return (
    <Animated.View style={style} testID="terminal-tabletop-deck">
      {/* The empty deck is where the keyboard opens; tapping it opens the keyboard. */}
      <Pressable
        style={TABLETOP_DECK_TARGET_STYLE}
        onPress={onPress}
        accessible={false}
        importantForAccessibility="no"
      />
    </Animated.View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  outputContainer: {
    flex: 1,
    minHeight: 0,
    position: "relative",
    backgroundColor: theme.colors.background,
  },
  terminalGestureContainer: {
    flex: 1,
    minHeight: 0,
  },
  attachOverlay: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0, 0, 0, 0.16)",
  },
  floatingCopyContainer: {
    position: "absolute",
    right: theme.spacing[3],
    bottom: theme.spacing[12],
    zIndex: 2,
  },
  errorRow: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  statusError: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.sm,
  },
  keyboardContainer: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
  },
  keyboardRows: {
    gap: theme.spacing[1],
    width: "100%",
    maxWidth: TERMINAL_KEY_BAR_MAX_WIDTH,
    alignSelf: "center",
  },
  keyboardRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  keyButton: {
    flex: 1,
    minWidth: 0,
    height: 34,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[1],
    backgroundColor: theme.colors.surface1,
  },
  keyButtonHovered: {
    backgroundColor: theme.colors.surface2,
  },
  keyButtonActive: {
    borderColor: theme.colors.primary,
    backgroundColor: theme.colors.surface2,
  },
  keyButtonText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    textAlign: "center",
  },
  keyButtonTextActive: {
    color: theme.colors.foreground,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[4],
  },
  stateText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));

const TERMINAL_EMULATOR_DOM_PROPS = {
  style: { flex: 1 },
  matchContents: false,
  scrollEnabled: true,
  nestedScrollEnabled: true,
  overScrollMode: "never" as const,
  bounces: false,
  automaticallyAdjustContentInsets: false,
  contentInsetAdjustmentBehavior: "never" as const,
};
