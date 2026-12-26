import {
  type ComponentType,
  type Ref,
  type RefObject,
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
  TerminalLocalFileLinkSource,
  TerminalLocalFileLinkTarget,
} from "../../components/terminal-emulator-contract";
import { useRetainedPanelActive } from "../../components/retained-panel";
import { requireInputModeReplay } from "../../components/terminal-replay-gate";
import { useStableEvent } from "../../hooks/use-stable-event";
import type { ClaimedShortcut } from "../../keyboard";
import type { TerminalAppShortcut } from "../../../../paseo-ghostty-terminal/src";
import { resolveTerminalFontFamily, resolveTerminalFontSize } from "../runtime/terminal-font";
import { findAppShortcut } from "./find";
import {
  type TerminalLinkClick,
  type TerminalLinkLine,
  TerminalLinks,
  type TextSpan,
} from "./links";
import { toTerminalPalette } from "./palette";
import { type GhosttyTerminalNative, type TerminalGridSize, TerminalSession } from "./session";

export type { TerminalLinkClick, TerminalLinkLine, TextSpan } from "./links";
export type { GhosttyTerminalNative } from "./session";

export interface GhosttySurfaceHandle {
  focus(): void;
  blur(): void;
  /** Sends `text` to the program as pasted. */
  paste(text: string): void;
  /**
   * The links of hovered line `line`. The view underlines the one under the
   * pointer and reports a click on it.
   */
  showLinks(line: number, links: TextSpan[]): void;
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
  /** The line the pointer came to. */
  onLinkLine(line: TerminalLinkLine): void;
  onLinkClick(click: TerminalLinkClick): void;
}

/** The native terminal and what it needs from the app. */
export interface GpuiTerminalBindings {
  native: GhosttyTerminalNative;
  Surface: ComponentType<GhosttySurfaceProps>;
  /** Calls `listener` with the keys the app has bound, then on every change. */
  subscribeAppShortcuts(listener: (shortcuts: readonly ClaimedShortcut[]) => void): () => void;
  /** Opens a link when the app gives no opener of its own. */
  openExternalUrl(url: string): Promise<void>;
}

export function createGpuiTerminalEmulator(bindings: GpuiTerminalBindings) {
  const { native, Surface, subscribeAppShortcuts, openExternalUrl } = bindings;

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

  /** The links of the view that paints session `sessionId`. */
  function useTerminalLinks(
    sessionId: string,
    surfaceRef: RefObject<GhosttySurfaceHandle | null>,
    props: TerminalEmulatorProps,
  ): TerminalLinks {
    const showLinks = useStableEvent((line: number, found: TextSpan[]) =>
      surfaceRef.current?.showLinks(line, found),
    );
    const openUrl = useStableEvent(
      (url: string) => void (props.onOpenExternalUrl ?? openExternalUrl)(url),
    );
    const resolveFile = useStableEvent(
      async (source: TerminalLocalFileLinkSource) =>
        (await props.onResolveLocalFileLink?.(source)) ?? null,
    );
    const openFile = useStableEvent(
      (target: TerminalLocalFileLinkTarget, disposition: "main" | "side") =>
        void props.onOpenLocalFileLink?.(target, disposition),
    );
    // A view numbers its lines from the start, so each session has its own.
    const links = useMemo(
      () => ({
        sessionId,
        current: new TerminalLinks({ showLinks, openUrl, resolveFile, openFile }),
      }),
      [sessionId, showLinks, openUrl, resolveFile, openFile],
    ).current;
    useEffect(() => () => links.forget(), [links]);
    return links;
  }

  function GpuiTerminal(props: TerminalEmulatorProps) {
    const {
      ref,
      streamKey,
      testId = "terminal-surface",
      terminalTheme,
      characterWidths,
      scrollbackLines,
      allowPaste = true,
      fontFamily,
      fontSize,
      focusRequestToken = 0,
      resizeRequestToken = 0,
    } = props;
    const allowPasteRef = useRef(allowPaste);
    allowPasteRef.current = allowPaste;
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
        paste: (text) => {
          if (!allowPasteRef.current) return;
          surfaceRef.current?.paste(text);
        },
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

    const links = useTerminalLinks(session.id, surfaceRef, props);
    const handleLinkLine = useStableEvent((line: TerminalLinkLine) => void links.hover(line));
    const handleLinkClick = useStableEvent((click: TerminalLinkClick) => links.click(click));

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
        onLinkLine={handleLinkLine}
        onLinkClick={handleLinkClick}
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
