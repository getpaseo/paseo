import type { RefObject } from "react";
import type { TerminalEmulatorHandle } from "@/components/terminal-emulator-contract";

export interface TerminalFindShortcutInput {
  active: boolean;
  terminal: RefObject<TerminalEmulatorHandle | null>;
  onShortcut(): void;
}

// Outside the web there is no document to listen on. An emulator that owns a
// keyboard asks for find through its `onFindRequest` prop instead.
export function useTerminalFindShortcut(_input: TerminalFindShortcutInput): void {}
