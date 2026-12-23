import type { CodegenTypes, TurboModule } from "react-native";
import { TurboModuleRegistry } from "react-native";

/** Colors are 0xRRGGBB unless said otherwise. `ansi` is the eight normal colors, then the eight bright ones. */
export interface TerminalPalette {
  foreground: number;
  background: number;
  cursor: number;
  ansi: Array<number>;
  /** 0xAARRGGBB, painted over selected cells. */
  selectionBackground: number;
  /** The color of selected text. Without it each character keeps its own. */
  selectionForeground?: number;
}

export interface SessionConfig {
  cols: number;
  rows: number;
  characterWidths: "graphemes" | "legacy";
  scrollbackLines: number;
  theme: TerminalPalette;
}

export interface InputModeChange {
  sessionId: string;
  bracketedPaste: boolean;
  focusReporting: boolean;
  mouseTracking: boolean;
  alternateScreen: boolean;
  kittyKeyboardFlags: number;
}

/** Calls run in order off the JS thread. Calls for a session that does not exist do nothing. */
export interface Spec extends TurboModule {
  createSession(sessionId: string, config: SessionConfig): Promise<void>;
  destroySession(sessionId: string): void;
  writeOutput(sessionId: string, data: ArrayBuffer): void;
  /** Resets the terminal. Nothing repaints until `replayEnd`. */
  replayBegin(sessionId: string): void;
  replayData(sessionId: string, data: ArrayBuffer): void;
  replayEnd(sessionId: string): void;
  resize(sessionId: string, cols: number, rows: number): void;
  setTheme(sessionId: string, theme: TerminalPalette): void;
  clear(sessionId: string): void;
  /** The selected text, or an empty string. */
  getSelection(sessionId: string): Promise<string>;
  readonly onInputModeChange: CodegenTypes.EventEmitter<InputModeChange>;
}

export default TurboModuleRegistry.getEnforcing<Spec>("NativeGhosttyTerminal");
