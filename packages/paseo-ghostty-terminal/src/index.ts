import { Commands } from "./GhosttyTerminalViewNativeComponent";

export { toExactArrayBuffer } from "./array-buffer";
export { default as GhosttyTerminalView } from "./GhosttyTerminalViewNativeComponent";
export type { TerminalAppShortcut } from "./GhosttyTerminalViewNativeComponent";
export { default as NativeGhosttyTerminal } from "./NativeGhosttyTerminal";
export type {
  InputModeChange,
  SearchResult,
  SessionConfig,
  TerminalPalette,
} from "./NativeGhosttyTerminal";

// React Native codegen reserves the export name `Commands` for the module that declares them.
export const GhosttyTerminalViewCommands = Commands;
