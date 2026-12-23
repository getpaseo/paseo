// Imports everything the terminal emulator contract must not reach, so that
// terminal-emulator-contract.test.ts can prove its check sees it.
import type { ITheme } from "@xterm/xterm";
import type { TerminalEmulatorRuntime } from "@/terminal/runtime/terminal-emulator-runtime";

export type ForbiddenContractDependencies = [ITheme, TerminalEmulatorRuntime];
