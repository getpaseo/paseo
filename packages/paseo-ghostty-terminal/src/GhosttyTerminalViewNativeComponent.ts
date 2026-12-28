import { codegenNativeCommands, codegenNativeComponent } from "react-native";
import type { CodegenTypes, HostComponent, ViewProps } from "react-native";

/** A W3C `KeyboardEvent.code` and the modifiers held with it. `meta` is Command on macOS. */
export type TerminalAppShortcut = Readonly<{
  code: string;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  meta: boolean;
}>;

export interface NativeProps extends ViewProps {
  sessionId: string;
  fontFamily?: string;
  fontSize?: CodegenTypes.Float;
  /** Whether the user can see the view. A hidden view is never repainted. */
  presented: boolean;
  /** Keys the terminal leaves to the app, so that they reach `onKeyDown`. */
  appShortcuts?: ReadonlyArray<TerminalAppShortcut>;
  /** What to write to the program: keys, pasted text, mouse and focus reports. */
  onTerminalInput?: CodegenTypes.DirectEventHandler<Readonly<{ data: string }>>;
  /**
   * The grid that fits the view, when it changes. The view does not resize the
   * session.
   */
  onTerminalResize?: CodegenTypes.DirectEventHandler<
    Readonly<{ cols: CodegenTypes.Int32; rows: CodegenTypes.Int32 }>
  >;
  /** Whether anything is selected, when that changes. */
  onTerminalSelectionChange?: CodegenTypes.DirectEventHandler<Readonly<{ hasSelection: boolean }>>;
  /**
   * The line the pointer came to, rows that soft-wrapped into one another
   * joined, once per line. `setLinks` answers with what links in it.
   */
  onTerminalLinkLine?: CodegenTypes.DirectEventHandler<
    Readonly<{
      line: CodegenTypes.Int32;
      text: string;
      /** The targets of the OSC 8 links in `text`. */
      hyperlinkUris: string[];
      /** A start and an end for each, in UTF-16 code units of `text`. */
      hyperlinkSpans: CodegenTypes.Int32[];
    }>
  >;
  /** A link was clicked. `offset` is where it starts in the line. */
  onTerminalLinkActivate?: CodegenTypes.DirectEventHandler<
    Readonly<{
      line: CodegenTypes.Int32;
      offset: CodegenTypes.Int32;
      /** The click asked to open it beside what is shown. */
      side: boolean;
    }>
  >;
}

type GhosttyTerminalViewType = HostComponent<NativeProps>;

interface NativeCommands {
  focus: (viewRef: React.ElementRef<GhosttyTerminalViewType>) => void;
  blur: (viewRef: React.ElementRef<GhosttyTerminalViewType>) => void;
  /** Sends `text` to the program as pasted. */
  paste: (viewRef: React.ElementRef<GhosttyTerminalViewType>, text: string) => void;
  /**
   * The links of line `line`, as a start and an end for each. The view
   * underlines the one under the pointer and reports a click on it.
   */
  setLinks: (
    viewRef: React.ElementRef<GhosttyTerminalViewType>,
    line: CodegenTypes.Int32,
    spans: CodegenTypes.Int32[],
  ) => void;
}

export const Commands: NativeCommands = codegenNativeCommands<NativeCommands>({
  supportedCommands: ["focus", "blur", "paste", "setLinks"],
});

export default codegenNativeComponent<NativeProps>("PaseoGhosttyTerminalView", {
  interfaceOnly: true,
}) as GhosttyTerminalViewType;
