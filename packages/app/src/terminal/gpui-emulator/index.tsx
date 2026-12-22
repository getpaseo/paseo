import {
  type ComponentProps,
  type ElementRef,
  type Ref,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { StyleSheet } from "react-native";
import type {
  TerminalEmulatorHandle,
  TerminalEmulatorProps,
} from "../../components/terminal-emulator-contract";
import { useRetainedPanelActive } from "../../components/retained-panel";
import { TerminalUpdateHost } from "../../components/terminal-update-host";
import { useStableEvent } from "../../hooks/use-stable-event";
import type { ClaimedShortcut } from "../../keyboard";
import type {
  GhosttyTerminalView,
  GhosttyTerminalViewCommands,
  TerminalAppShortcut,
} from "../../../../paseo-ghostty-terminal/src";
import { resolveTerminalRendererSelection } from "../native-renderer/terminal-renderer-capability";
import { resolveTerminalFontFamily, resolveTerminalFontSize } from "../runtime/terminal-font";
import { toTerminalPalette } from "./palette";
import { type GhosttyTerminalNative, TerminalSession } from "./session";

export type GhosttySurfaceProps = ComponentProps<typeof GhosttyTerminalView> & {
  ref: Ref<ElementRef<typeof GhosttyTerminalView>>;
};

/** The native terminal and what it needs from the app. */
export interface GpuiTerminalBindings {
  native: GhosttyTerminalNative;
  Surface: typeof GhosttyTerminalView;
  commands: typeof GhosttyTerminalViewCommands;
  toExactArrayBuffer(data: Uint8Array): ArrayBuffer;
  /** Calls `listener` with the keys the app has bound, then on every change. */
  subscribeAppShortcuts(listener: (shortcuts: readonly ClaimedShortcut[]) => void): () => void;
}

export function createGpuiTerminalEmulator(bindings: GpuiTerminalBindings) {
  const { native, Surface, commands, toExactArrayBuffer, subscribeAppShortcuts } = bindings;

  function useAppShortcuts(): TerminalAppShortcut[] {
    const [shortcuts, setShortcuts] = useState<TerminalAppShortcut[]>([]);
    useEffect(
      () =>
        subscribeAppShortcuts((claimed) =>
          setShortcuts(
            claimed.map(({ code, shift, alt, ctrl, meta }) => ({
              code,
              shift,
              alt,
              ctrl: ctrl === true,
              meta: meta === true,
            })),
          ),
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
    const viewRef = useRef<ElementRef<typeof GhosttyTerminalView>>(null);
    const presented = useRetainedPanelActive();
    const appShortcuts = useAppShortcuts();
    const palette = useMemo(() => toTerminalPalette(terminalTheme), [terminalTheme]);
    const currentPalette = useStableEvent(() => palette);

    const handleResize = useStableEvent(props.onResize ?? (() => {}));
    const handleReady = useStableEvent((change: { streamKey: string; isReady: boolean }) =>
      props.onRendererReadyChange?.(change),
    );
    const handleInputModeChange = useStableEvent(props.onInputModeChange ?? (() => {}));

    // A terminal keeps these for life, so changing one takes a new terminal.
    const session = useMemo(
      () =>
        new TerminalSession({
          native,
          toExactArrayBuffer,
          streamKey,
          characterWidths,
          scrollbackLines,
          currentTheme: currentPalette,
          events: {
            onResize: (event) => void handleResize(event),
            onReady: (isReady) => handleReady({ streamKey, isReady }),
            onInputModeChange: (state) => void handleInputModeChange(state),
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
      if (!viewRef.current) return;
      commands.focus(viewRef.current);
      session.claimSize();
    });

    useEffect(() => {
      if (focusRequestToken > 0) focus();
    }, [focus, focusRequestToken]);

    useImperativeHandle(
      ref,
      (): TerminalEmulatorHandle => ({
        writeOutput: (data) => session.writeOutput(data),
        replay: (event) => session.replay(event),
        paste: (text) => {
          if (viewRef.current) commands.paste(viewRef.current, text);
        },
        copySelection: async (clipboard) => {
          const text = await session.getSelection();
          if (text) await clipboard.writeText(text);
          return text;
        },
        clear: () => session.clear(),
        claimSize: () => session.claimSize(),
        showKeyboard: focus,
        blur: () => {
          if (viewRef.current) commands.blur(viewRef.current);
        },
      }),
      [focus, session],
    );

    const handleSurfaceFocus = useStableEvent(() => void props.onFocus?.());
    const handleSurfaceInput = useStableEvent<
      Parameters<NonNullable<GhosttySurfaceProps["onTerminalInput"]>>,
      void
    >(({ nativeEvent }) => void props.onInput?.({ data: nativeEvent.data, source: "terminal" }));
    const handleSurfaceResize = useStableEvent<
      Parameters<NonNullable<GhosttySurfaceProps["onTerminalResize"]>>,
      void
    >(({ nativeEvent: { cols, rows } }) => session.setSize({ cols, rows }));

    const style = useMemo(
      () => [styles.surface, { backgroundColor: terminalTheme.background }],
      [terminalTheme.background],
    );

    return (
      <Surface
        ref={viewRef}
        testID={testId}
        style={style}
        sessionId={session.id}
        presented={presented}
        fontFamily={resolveTerminalFontFamily(fontFamily)}
        fontSize={resolveTerminalFontSize(fontSize)}
        appShortcuts={appShortcuts}
        onFocus={handleSurfaceFocus}
        onTerminalInput={handleSurfaceInput}
        onTerminalResize={handleSurfaceResize}
      />
    );
  }

  return function TerminalEmulator(props: TerminalEmulatorProps) {
    const selection = resolveTerminalRendererSelection({
      supportsTerminalInputModeReplay: props.supportsTerminalInputModeReplay,
    });
    if (selection === "update-host") return <TerminalUpdateHost {...props} />;
    return <GpuiTerminal {...props} />;
  };
}

const styles = StyleSheet.create({
  surface: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
});
