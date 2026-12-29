import { codegenNativeCommands, codegenNativeComponent } from "react-native";
import type { CodegenTypes, HostComponent, ViewProps } from "react-native";

/** A W3C `KeyboardEvent.code` and the modifiers held with it. `meta` is Command on macOS. */
export type AppShortcut = Readonly<{
  code: string;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  meta: boolean;
}>;

export interface NativeProps extends ViewProps {
  /** Whether the user can see the view. Hiding releases focus so hidden tabs never steal input. */
  presented: boolean;
  /** Initial buffer text loaded on mount to avoid an empty-frame flash. */
  initialContent: string;
  /** Revision matching `initialContent`; echoed on every `onEditorChange`. */
  initialContentRevision: CodegenTypes.Int32;
  /** File line separator (`"\n"`, `"\r\n"`, or `"\r"`). Emitted text is normalized to this. */
  lineSeparator: string;
  /** Canonical Paseo language name, or `""` for plain text. */
  language: string;
  /** Soft-wrap long lines (used for prose such as Markdown). */
  softWrap: boolean;
  /** Reserved for Vim keybindings (no-op until the Vim milestone wires it). */
  vimEnabled: boolean;
  /** JSON encoding `EditorVisualTheme`. */
  appearance: string;
  /** Shortcuts left to the app so the editor never consumes them. */
  appShortcuts?: ReadonlyArray<AppShortcut>;
  /** Fired once `initialContent` has been loaded into the editor. */
  onEditorReady?: CodegenTypes.DirectEventHandler<Readonly<{}>>;
  /** Fired on user edits with the normalized full text and active `contentRevision`. */
  onEditorChange?: CodegenTypes.DirectEventHandler<
    Readonly<{ text: string; contentRevision: CodegenTypes.Int32 }>
  >;
  /** Fired when the active cursor moves (1-based line and column). */
  onEditorCursor?: CodegenTypes.DirectEventHandler<
    Readonly<{ line: CodegenTypes.Int32; column: CodegenTypes.Int32 }>
  >;
  /** Fired when the editor gains or loses focus. */
  onEditorFocusChange?: CodegenTypes.DirectEventHandler<Readonly<{ focused: boolean }>>;
  /** Fired with updated match status and whether the active match sits under the top-right find bar. */
  onEditorSearchResult?: CodegenTypes.DirectEventHandler<
    Readonly<{
      query: string;
      index: CodegenTypes.Int32;
      count: CodegenTypes.Int32;
      matchCoversTopRight: boolean;
    }>
  >;
  /** Reserved for Vim mode transitions. */
  onEditorVimMode?: CodegenTypes.DirectEventHandler<Readonly<{ mode: string }>>;
  /** Reserved for Vim `:w`. */
  onEditorSave?: CodegenTypes.DirectEventHandler<Readonly<{}>>;
}

type CodeEditorViewType = HostComponent<NativeProps>;

interface NativeCommands {
  /** Replaces buffer contents silently without emitting `onEditorChange`, keeping cursor clamped. */
  setContent: (
    viewRef: React.ElementRef<CodeEditorViewType>,
    text: string,
    contentRevision: CodegenTypes.Int32,
  ) => void;
  /** Selects the 1-based inclusive line range and scrolls it into view. */
  reveal: (
    viewRef: React.ElementRef<CodeEditorViewType>,
    lineStart: CodegenTypes.Int32,
    lineEnd: CodegenTypes.Int32,
  ) => void;
  /**
   * Updates the literal search query and steps (`"current" | "next" | "previous"`).
   * Case-insensitive matching folds ASCII characters only (GPUI Kit 0.10.0 limit).
   */
  search: (viewRef: React.ElementRef<CodeEditorViewType>, query: string, step: string) => void;
  /** Replaces the current match or all matches when `all` is true. */
  replace: (
    viewRef: React.ElementRef<CodeEditorViewType>,
    replacement: string,
    all: boolean,
  ) => void;
  /** Clears match highlights and ends the active search session. */
  clearSearch: (viewRef: React.ElementRef<CodeEditorViewType>) => void;
  /** Requests keyboard focus for the editor. */
  focus: (viewRef: React.ElementRef<CodeEditorViewType>) => void;
  /** Reports the overlaid find widget dimensions for `matchCoversTopRight` obstruction checks. */
  setFindWidgetSize: (
    viewRef: React.ElementRef<CodeEditorViewType>,
    width: CodegenTypes.Double,
    height: CodegenTypes.Double,
  ) => void;
}

export const Commands: NativeCommands = codegenNativeCommands<NativeCommands>({
  supportedCommands: [
    "setContent",
    "reveal",
    "search",
    "replace",
    "clearSearch",
    "focus",
    "setFindWidgetSize",
  ],
});

export default codegenNativeComponent<NativeProps>("PaseoCodeEditorView", {
  interfaceOnly: true,
}) as CodeEditorViewType;
