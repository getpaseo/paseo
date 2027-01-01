import {
  type ComponentProps,
  type ElementRef,
  useCallback,
  useImperativeHandle,
  useRef,
} from "react";
import {
  hasActiveOverlay,
  registerFocusedTextInput,
  subscribeHardwareKeyboard,
  subscribeHardwareKeyboardClaimedShortcuts,
  useKeyboardFocusSurface,
} from "@/keyboard";
import { getShortcutOs } from "@/utils/shortcut-platform";
// The package is not an npm workspace; the GPUI host autolinks it by path.
import {
  CodeEditorView,
  CodeEditorViewCommands as commands,
} from "../../../../../paseo-code-editor/src";
import { createGpuiFileEditorView, type GpuiCodeEditorSurfaceProps } from "./gpui-editor";

type NativeProps = ComponentProps<typeof CodeEditorView>;

function CodeEditorSurface({
  ref,
  onEditorReady,
  onEditorChange,
  onEditorCursor,
  onEditorFocusChange,
  onEditorSearchResult,
  onEditorVimMode,
  onEditorSave,
  ...props
}: GpuiCodeEditorSurfaceProps) {
  const view = useRef<ElementRef<typeof CodeEditorView>>(null);

  useImperativeHandle(
    ref,
    () => ({
      setContent: (text, contentRevision) => {
        if (view.current) commands.setContent(view.current, text, contentRevision);
      },
      reveal: (lineStart, lineEnd) => {
        if (view.current) commands.reveal(view.current, lineStart, lineEnd);
      },
      search: (query, step) => {
        if (view.current) commands.search(view.current, query, step);
      },
      replace: (replacement, all) => {
        if (view.current) commands.replace(view.current, replacement, all);
      },
      clearSearch: () => {
        if (view.current) commands.clearSearch(view.current);
      },
      focus: () => {
        if (view.current) commands.focus(view.current);
      },
      setFindWidgetSize: (width, height) => {
        if (view.current) commands.setFindWidgetSize(view.current, width, height);
      },
    }),
    [],
  );

  const handleReady = useCallback<NonNullable<NativeProps["onEditorReady"]>>(
    () => onEditorReady(),
    [onEditorReady],
  );
  const handleChange = useCallback<NonNullable<NativeProps["onEditorChange"]>>(
    ({ nativeEvent }) => onEditorChange(nativeEvent),
    [onEditorChange],
  );
  const handleCursor = useCallback<NonNullable<NativeProps["onEditorCursor"]>>(
    ({ nativeEvent }) => onEditorCursor(nativeEvent),
    [onEditorCursor],
  );
  const handleFocusChange = useCallback<NonNullable<NativeProps["onEditorFocusChange"]>>(
    ({ nativeEvent }) => onEditorFocusChange(nativeEvent),
    [onEditorFocusChange],
  );
  const handleSearchResult = useCallback<NonNullable<NativeProps["onEditorSearchResult"]>>(
    ({ nativeEvent }) => onEditorSearchResult(nativeEvent),
    [onEditorSearchResult],
  );
  const handleVimMode = useCallback<NonNullable<NativeProps["onEditorVimMode"]>>(
    ({ nativeEvent }) => onEditorVimMode(nativeEvent),
    [onEditorVimMode],
  );
  const handleSave = useCallback<NonNullable<NativeProps["onEditorSave"]>>(
    () => onEditorSave(),
    [onEditorSave],
  );

  return (
    <CodeEditorView
      {...props}
      ref={view}
      onEditorReady={handleReady}
      onEditorChange={handleChange}
      onEditorCursor={handleCursor}
      onEditorFocusChange={handleFocusChange}
      onEditorSearchResult={handleSearchResult}
      onEditorVimMode={handleVimMode}
      onEditorSave={handleSave}
    />
  );
}

export const FileEditorView = createGpuiFileEditorView({
  Surface: CodeEditorSurface,
  subscribeHardwareKeyboard,
  subscribeHardwareKeyboardClaimedShortcuts,
  hasActiveOverlay,
  useKeyboardFocusSurface,
  registerFocusedTextInput,
  getShortcutOs,
});
