import {
  type ComponentProps,
  type ElementRef,
  useCallback,
  useImperativeHandle,
  useRef,
} from "react";
import { subscribeHardwareKeyboardClaimedShortcuts } from "@/keyboard";
import { openExternalUrl } from "@/utils/open-external-url";
import {
  createGpuiTerminalEmulator,
  type GhosttySurfaceProps,
  type GhosttyTerminalNative,
} from "@/terminal/gpui-emulator";
// The package is not an npm workspace; the GPUI host autolinks it by path.
import {
  GhosttyTerminalView,
  GhosttyTerminalViewCommands as commands,
  NativeGhosttyTerminal as native,
  toExactArrayBuffer,
} from "../../../paseo-ghostty-terminal/src";

type NativeProps = ComponentProps<typeof GhosttyTerminalView>;

const terminal: GhosttyTerminalNative = {
  createSession: (id, config) => native.createSession(id, config),
  destroySession: (id) => native.destroySession(id),
  writeOutput: (id, data) => native.writeOutput(id, toExactArrayBuffer(data)),
  replayBegin: (id) => native.replayBegin(id),
  replayData: (id, data) => native.replayData(id, toExactArrayBuffer(data)),
  replayEnd: (id) => native.replayEnd(id),
  resize: (id, cols, rows) => native.resize(id, cols, rows),
  setTheme: (id, theme) => native.setTheme(id, theme),
  clear: (id) => native.clear(id),
  getSelection: (id) => native.getSelection(id),
  onInputModeChange: (listener) => {
    const subscription = native.onInputModeChange(listener);
    return () => subscription.remove();
  },
  search: (id, query, step) => native.search(id, query, step),
  clearSearch: (id) => native.clearSearch(id),
  onSearchResult: (listener) => {
    const subscription = native.onSearchResult(listener);
    return () => subscription.remove();
  },
};

function GhosttySurface({
  ref,
  onInput,
  onGridResize,
  onSelectionChange,
  onViewResize,
  onLinkLine,
  onLinkClick,
  ...props
}: GhosttySurfaceProps) {
  const view = useRef<ElementRef<typeof GhosttyTerminalView>>(null);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        if (view.current) commands.focus(view.current);
      },
      blur: () => {
        if (view.current) commands.blur(view.current);
      },
      paste: (text) => {
        if (view.current) commands.paste(view.current, text);
      },
      showLinks: (line, links) => {
        const spans = links.flatMap(({ start, end }) => [start, end]);
        if (view.current) commands.setLinks(view.current, line, spans);
      },
    }),
    [],
  );

  const handleInput = useCallback<NonNullable<NativeProps["onTerminalInput"]>>(
    ({ nativeEvent }) => onInput(nativeEvent.data),
    [onInput],
  );
  const handleResize = useCallback<NonNullable<NativeProps["onTerminalResize"]>>(
    ({ nativeEvent: { cols, rows } }) => onGridResize({ cols, rows }),
    [onGridResize],
  );
  const handleSelectionChange = useCallback<NonNullable<NativeProps["onTerminalSelectionChange"]>>(
    ({ nativeEvent }) => onSelectionChange(nativeEvent.hasSelection),
    [onSelectionChange],
  );

  const handleLinkLine = useCallback<NonNullable<NativeProps["onTerminalLinkLine"]>>(
    ({ nativeEvent: { line, text, hyperlinkUris, hyperlinkSpans } }) => {
      // The view sends the spans flat, a start and an end for each URI.
      const hyperlinks = hyperlinkUris.map((uri, index) => ({
        uri,
        start: hyperlinkSpans[index * 2],
        end: hyperlinkSpans[index * 2 + 1],
      }));
      onLinkLine({ line, text, hyperlinks });
    },
    [onLinkLine],
  );
  const handleLinkClick = useCallback<NonNullable<NativeProps["onTerminalLinkActivate"]>>(
    ({ nativeEvent }) => onLinkClick(nativeEvent),
    [onLinkClick],
  );

  const handleLayout = useCallback<NonNullable<NativeProps["onLayout"]>>(
    ({ nativeEvent: { layout } }) => onViewResize({ width: layout.width, height: layout.height }),
    [onViewResize],
  );

  return (
    <GhosttyTerminalView
      {...props}
      ref={view}
      onTerminalInput={handleInput}
      onTerminalResize={handleResize}
      onTerminalSelectionChange={handleSelectionChange}
      onTerminalLinkLine={handleLinkLine}
      onTerminalLinkActivate={handleLinkClick}
      onLayout={handleLayout}
    />
  );
}

export default createGpuiTerminalEmulator({
  native: terminal,
  Surface: GhosttySurface,
  subscribeAppShortcuts: subscribeHardwareKeyboardClaimedShortcuts,
  openExternalUrl,
});
