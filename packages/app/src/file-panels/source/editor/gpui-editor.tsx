import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type Ref,
} from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { useRetainedPanelActive } from "@/components/retained-panel";
import type { ClaimedShortcut, HardwareKeyboardEvent } from "@/keyboard";
import { findShortcut, type FindShortcutPlatform } from "@/pane-find/find-shortcut";
import { usePaneFocus } from "@/panels/pane-context";
import type { ShortcutOs } from "@/utils/format-shortcut";
import type { AppShortcut } from "../../../../../paseo-code-editor/src";
import {
  FileFind,
  GpuiFileFindModel,
  type GpuiSearchResult,
  type NativeFindTarget,
} from "../find/index.gpui";
import type { FileEditorViewProps } from "./contract";
import { detectLanguageForFile, shouldSoftWrapFile } from "./language/detect";

/** Native commands exposed by `PaseoCodeEditorView`. */
export interface GpuiCodeEditorSurfaceHandle extends NativeFindTarget {
  setContent(text: string, contentRevision: number): void;
  reveal(lineStart: number, lineEnd: number): void;
}

/** Normalized props accepted by the native surface adapter. */
export interface GpuiCodeEditorSurfaceProps {
  ref: Ref<GpuiCodeEditorSurfaceHandle>;
  testID?: string;
  style: StyleProp<ViewStyle>;
  presented: boolean;
  initialContent: string;
  initialContentRevision: number;
  lineSeparator: string;
  language: string;
  softWrap: boolean;
  vimEnabled: boolean;
  appearance: string;
  appShortcuts: readonly AppShortcut[];
  onEditorReady(): void;
  onEditorChange(event: { text: string; contentRevision: number }): void;
  onEditorCursor(event: { line: number; column: number }): void;
  onEditorFocusChange(event: { focused: boolean }): void;
  onEditorSearchResult(event: GpuiSearchResult): void;
  onEditorVimMode(event: { mode: string }): void;
  onEditorSave(): void;
}

export interface GpuiFileEditorBindings {
  Surface: ComponentType<GpuiCodeEditorSurfaceProps>;
  subscribeHardwareKeyboard(listener: (event: HardwareKeyboardEvent) => void): () => void;
  subscribeHardwareKeyboardClaimedShortcuts(
    listener: (shortcuts: readonly ClaimedShortcut[]) => void,
  ): () => void;
  hasActiveOverlay(): boolean;
  useKeyboardFocusSurface(surface: "editable", focused: boolean): void;
  registerFocusedTextInput(): () => void;
  getShortcutOs(): ShortcutOs;
}

export function saveShortcut(platform: FindShortcutPlatform): AppShortcut {
  return {
    code: "KeyS",
    ctrl: !platform.isMac,
    meta: platform.isMac,
    shift: false,
    alt: false,
  };
}

export function isSaveShortcut(
  event: Pick<HardwareKeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  platform: FindShortcutPlatform,
): boolean {
  const shortcut = saveShortcut(platform);
  return (
    event.key.toLowerCase() === "s" &&
    event.ctrlKey === shortcut.ctrl &&
    event.metaKey === shortcut.meta &&
    event.shiftKey === shortcut.shift &&
    event.altKey === shortcut.alt
  );
}

export function buildEditorAppShortcuts(
  claimed: readonly ClaimedShortcut[],
  platform: FindShortcutPlatform,
): AppShortcut[] {
  const find = findShortcut(platform);
  const save = saveShortcut(platform);
  return [
    { code: find.code, shift: find.shift, alt: find.alt, ctrl: find.ctrl, meta: find.meta },
    save,
    ...claimed.map(({ code, shift, alt, ctrl, meta }) => ({
      code,
      shift,
      alt,
      ctrl: ctrl === true,
      meta: meta === true,
    })),
  ];
}

export function createGpuiFileEditorView(bindings: GpuiFileEditorBindings) {
  const {
    Surface,
    subscribeHardwareKeyboard,
    subscribeHardwareKeyboardClaimedShortcuts,
    hasActiveOverlay,
    useKeyboardFocusSurface,
    registerFocusedTextInput,
    getShortcutOs,
  } = bindings;

  function useAppShortcuts(): AppShortcut[] {
    const [shortcuts, setShortcuts] = useState<AppShortcut[]>([]);
    useEffect(
      () =>
        subscribeHardwareKeyboardClaimedShortcuts((claimed) => {
          setShortcuts(buildEditorAppShortcuts(claimed, { isMac: getShortcutOs() === "mac" }));
        }),
      [],
    );
    return shortcuts;
  }

  return function GpuiFileEditorView({
    model,
    filename,
    location,
    navigationRevision,
    vimEnabled,
    theme,
    onCursorChange,
    onVimModeChange,
    onReady,
  }: FileEditorViewProps) {
    const [find] = useState(() => new GpuiFileFindModel());
    const surfaceRef = useRef<GpuiCodeEditorSurfaceHandle>(null);
    const presented = useRetainedPanelActive();
    const { isInteractive } = usePaneFocus();
    const appShortcuts = useAppShortcuts();
    const snapshot = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);

    const initialRef = useRef({
      content: snapshot.content,
      contentRevision: snapshot.contentRevision,
    });
    const lastSentRevisionRef = useRef(initialRef.current.contentRevision);
    const lastRevealKeyRef = useRef<string | null>(null);
    const [ready, setReady] = useState(false);
    const [focused, setFocused] = useState(false);

    const onReadyRef = useRef(onReady);
    onReadyRef.current = onReady;
    const onCursorChangeRef = useRef(onCursorChange);
    onCursorChangeRef.current = onCursorChange;
    const onVimModeChangeRef = useRef(onVimModeChange);
    onVimModeChangeRef.current = onVimModeChange;

    // Clear the toolbar pill immediately when Vim is disabled, matching web.
    useEffect(() => {
      if (!vimEnabled) {
        onVimModeChangeRef.current(null);
      }
    }, [vimEnabled]);

    // Clear focus synchronously on hide so we stop claiming "editable" before the
    // native surface's async blur event arrives across the bridge.
    useLayoutEffect(() => {
      if (!presented) setFocused(false);
    }, [presented]);

    const editableFocused = focused && presented;
    useKeyboardFocusSurface("editable", editableFocused);
    useLayoutEffect(() => {
      if (!editableFocused) return;
      return registerFocusedTextInput();
    }, [editableFocused]);

    useLayoutEffect(() => {
      find.attach(surfaceRef.current);
      return () => find.attach(null);
    }, [find]);

    // Apply pending disk reloads before revealing lines in a single operation so
    // navigation never runs against a stale buffer. Echoed local edits keep the
    // same contentRevision and never re-enter setContent.
    useEffect(() => {
      const view = surfaceRef.current;
      if (!ready || !view) return;
      if (snapshot.contentRevision > lastSentRevisionRef.current) {
        lastSentRevisionRef.current = snapshot.contentRevision;
        view.setContent(snapshot.content, snapshot.contentRevision);
      }
      if (!location.lineStart) return;
      const lineEnd = location.lineEnd ?? location.lineStart;
      const revealKey = `${navigationRevision}:${location.lineStart}:${lineEnd}`;
      if (revealKey === lastRevealKeyRef.current) return;
      lastRevealKeyRef.current = revealKey;
      view.reveal(location.lineStart, lineEnd);
    }, [
      ready,
      snapshot.content,
      snapshot.contentRevision,
      location.lineEnd,
      location.lineStart,
      navigationRevision,
    ]);

    const saveActive = isInteractive && presented;
    useEffect(() => {
      if (!saveActive) return;
      return subscribeHardwareKeyboard((event) => {
        if (event.phase !== "down" || event.repeat || hasActiveOverlay()) return;
        if (isSaveShortcut(event, { isMac: getShortcutOs() === "mac" })) {
          void model.save();
        }
      });
    }, [model, saveActive]);

    const handleReady = useCallback(() => {
      setReady(true);
      onReadyRef.current();
    }, []);

    const handleChange = useCallback(
      (event: { text: string; contentRevision: number }) => {
        if (event.contentRevision < model.getSnapshot().contentRevision) return;
        model.edit(event.text);
      },
      [model],
    );

    const handleCursor = useCallback((event: { line: number; column: number }) => {
      onCursorChangeRef.current({ line: event.line, column: event.column });
    }, []);

    const handleFocusChange = useCallback(
      (event: { focused: boolean }) => {
        setFocused(event.focused && presented);
      },
      [presented],
    );

    const handleSearchResult = useCallback(
      (event: GpuiSearchResult) => {
        find.receiveResult(event);
      },
      [find],
    );

    const handleVimMode = useCallback((event: { mode: string }) => {
      onVimModeChangeRef.current(event.mode || null);
    }, []);

    const handleSave = useCallback(() => {
      void model.save();
    }, [model]);

    const appearance = useMemo(() => JSON.stringify(theme), [theme]);
    const language = detectLanguageForFile(filename) ?? "";
    const softWrap = shouldSoftWrapFile(filename);

    return (
      <View style={styles.frame}>
        <Surface
          ref={surfaceRef}
          testID="file-source-editor"
          style={styles.surface}
          presented={presented}
          initialContent={initialRef.current.content}
          initialContentRevision={initialRef.current.contentRevision}
          lineSeparator={snapshot.lineSeparator}
          language={language}
          softWrap={softWrap}
          vimEnabled={vimEnabled}
          appearance={appearance}
          appShortcuts={appShortcuts}
          onEditorReady={handleReady}
          onEditorChange={handleChange}
          onEditorCursor={handleCursor}
          onEditorFocusChange={handleFocusChange}
          onEditorSearchResult={handleSearchResult}
          onEditorVimMode={handleVimMode}
          onEditorSave={handleSave}
        />
        <FileFind model={find} />
      </View>
    );
  };
}

const styles = StyleSheet.create({
  frame: {
    flex: 1,
    position: "relative",
    minHeight: 0,
    minWidth: 0,
  },
  surface: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
});
