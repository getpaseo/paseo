import {
  type ComponentType,
  type Ref,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { type StyleProp, StyleSheet, type ViewStyle } from "react-native";
import type {
  TerminalEmulatorHandle,
  TerminalEmulatorProps,
} from "../../components/terminal-emulator-contract";
import { useRetainedPanelActive } from "../../components/retained-panel";
import { requireInputModeReplay } from "../../components/terminal-replay-gate";
import { useStableEvent } from "../../hooks/use-stable-event";
import type { ClaimedShortcut } from "../../keyboard";
import type { TerminalAppShortcut } from "../../../../paseo-ghostty-terminal/src";
import { resolveTerminalFontFamily, resolveTerminalFontSize } from "../runtime/terminal-font";
import { findAppShortcut } from "./find";
import { toTerminalPalette } from "./palette";
import { type GhosttyTerminalNative, type TerminalGridSize, TerminalSession } from "./session";

export type { GhosttyTerminalNative } from "./session";

export interface GhosttySurfaceHandle {
  focus(): void;
  blur(): void;
  /** Sends `text` to the program as pasted. */
  paste(text: string): void;
}

/** The view that paints a session and takes its input. */
export interface GhosttySurfaceProps {
  ref: Ref<GhosttySurfaceHandle>;
  testID: string;
  style: StyleProp<ViewStyle>;
  sessionId: string;
  presented: boolean;
  fontFamily: string;
  fontSize: number;
  appShortcuts: readonly TerminalAppShortcut[];
  onFocus(): void;
  /** What to write to the program. */
  onInput(data: string): void;
  /** The grid that fits the view, when it changes. */
  onGridResize(size: TerminalGridSize): void;
  /** Whether anything is selected, when that changes. */
  onSelectionChange(hasSelection: boolean): void;
  /** The view's size in logical pixels, when it changes. */
  onViewResize(size: { width: number; height: number }): void;
}

/** The native terminal and what it needs from the app. */
export interface GpuiTerminalBindings {
  native: GhosttyTerminalNative;
  Surface: ComponentType<GhosttySurfaceProps>;
  /** Calls `listener` with the keys the app has bound, then on every change. */
  subscribeAppShortcuts(listener: (shortcuts: readonly ClaimedShortcut[]) => void): () => void;
}

export function createGpuiTerminalEmulator(bindings: GpuiTerminalBindings) {
  const { native, Surface, subscribeAppShortcuts } = bindings;

  function useAppShortcuts(): TerminalAppShortcut[] {
    const [shortcuts, setShortcuts] = useState<TerminalAppShortcut[]>([]);
    useEffect(
      () =>
        subscribeAppShortcuts((claimed) =>
          setShortcuts([
            findAppShortcut(),
            ...claimed.map(({ code, shift, alt, ctrl, meta }) => ({
              code,
              shift,
              alt,
              ctrl: ctrl === true,
              meta: meta === true,
            })),
          ]),
        ),
      [],
    );
    return shortcuts;
  }

  function GpuiTerminal(props: TerminalEmulatorProps) {
    const {
      ref,
      streamKey,
      testId = "terminal-surface",
      terminalTheme,
      characterWidths,
      scrollbackLines,
      fontFamily,
      fontSize,
      focusRequestToken = 0,
      resizeRequestToken = 0,
    } = props;
    const surfaceRef = useRef<GhosttySurfaceHandle>(null);
    const presented = useRetainedPanelActive();
    const appShortcuts = useAppShortcuts();
    const palette = useMemo(() => toTerminalPalette(terminalTheme), [terminalTheme]);
    const currentPalette = useStableEvent(() => palette);

    const handleResize = useStableEvent(props.onResize ?? (() => {}));
    const handleReady = useStableEvent((change: { streamKey: string; isReady: boolean }) =>
      props.onRendererReadyChange?.(change),
    );
    const handleInputModeChange = useStableEvent(props.onInputModeChange ?? (() => {}));
    const handleFindResult = useStableEvent(props.onFindResult ?? (() => {}));

    // A terminal keeps these for life, so changing one takes a new terminal.
    const session = useMemo(
      () =>
        new TerminalSession({
          native,
          streamKey,
          characterWidths,
          scrollbackLines,
          currentTheme: currentPalette,
          events: {
            onResize: (event) => void handleResize(event),
            onReady: (isReady) => handleReady({ streamKey, isReady }),
            onInputModeChange: (state) => void handleInputModeChange(state),
            onFindResult: handleFindResult,
          },
        }),
      [
        streamKey,
        characterWidths,
        scrollbackLines,
        currentPalette,
        handleResize,
        handleReady,
        handleInputModeChange,
        handleFindResult,
      ],
    );

    useEffect(() => {
      session.start();
      return () => session.stop();
    }, [session]);

    useEffect(() => session.setTheme(palette), [session, palette]);

    useEffect(() => {
      if (resizeRequestToken > 0) session.reportSize({ shouldClaim: false });
    }, [session, resizeRequestToken]);

    const focus = useStableEvent(() => {
      if (!surfaceRef.current) return;
      surfaceRef.current.focus();
      session.claimSize();
    });

    useEffect(() => {
      if (focusRequestToken > 0) focus();
    }, [focus, focusRequestToken]);

    useImperativeHandle(
      ref,
      (): TerminalEmulatorHandle => ({
        find: session.find,
        writeOutput: (data) => session.writeOutput(data),
        replay: (event) => session.replay(event),
        paste: (text) => surfaceRef.current?.paste(text),
        copySelection: async (clipboard) => {
          const text = await session.getSelection();
          if (text) await clipboard.writeText(text);
          return text;
        },
        clear: () => session.clear(),
        claimSize: () => session.claimSize(),
        showKeyboard: focus,
        blur: () => surfaceRef.current?.blur(),
      }),
      [focus, session],
    );

    const handleSurfaceFocus = useStableEvent(() => void props.onFocus?.());
    const handleSurfaceInput = useStableEvent(
      (data: string) => void props.onInput?.({ data, source: "terminal" }),
    );
    const handleGridResize = useStableEvent((size: TerminalGridSize) => session.setSize(size));
    const handleSelectionChange = useStableEvent(
      (hasSelection: boolean) => void props.onSelectionChange?.(hasSelection),
    );

    const handleViewResize = useStableEvent((size: { width: number; height: number }) =>
      session.find.setViewSize(size),
    );

    const style = useMemo(
      () => [styles.surface, { backgroundColor: terminalTheme.background }],
      [terminalTheme.background],
    );

    return (
      <Surface
        ref={surfaceRef}
        testID={testId}
        style={style}
        sessionId={session.id}
        presented={presented}
        fontFamily={resolveTerminalFontFamily(fontFamily)}
        fontSize={resolveTerminalFontSize(fontSize)}
        appShortcuts={appShortcuts}
        onFocus={handleSurfaceFocus}
        onInput={handleSurfaceInput}
        onGridResize={handleGridResize}
        onSelectionChange={handleSelectionChange}
        onViewResize={handleViewResize}
      />
    );
  }

  return requireInputModeReplay(GpuiTerminal);
}

const styles = StyleSheet.create({
  surface: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
});
