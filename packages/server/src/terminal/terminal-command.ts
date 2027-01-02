import { findExecutable } from "../executable-resolution/executable-resolution.js";

// The field is assigned explicitly rather than declared as a constructor
// parameter property: the terminal worker loads this module under
// --experimental-strip-types, which erases types but cannot emit the
// assignment a parameter property implies.
export class TerminalCommandNotFoundError extends Error {
  readonly command: string;

  constructor(command: string) {
    super(`${command}: command not found`);
    this.name = "TerminalCommandNotFoundError";
    this.command = command;
  }
}

export interface ResolveTerminalCommandInput {
  command: string;
  platform?: NodeJS.Platform;
  resolveExecutable?: (name: string) => Promise<string | null>;
}

/**
 * Resolves a profile command (e.g. `claude`) on Windows PATH/PATHEXT so the PTY backend receives
 * the real executable or `.cmd`/`.bat` path. On POSIX and when unresolved, returns the command
 * unchanged so the PTY backend enforces executability or reports the error directly.
 */
export async function resolveTerminalCommand(input: ResolveTerminalCommandInput): Promise<string> {
  const platform = input.platform ?? process.platform;
  if (platform !== "win32") {
    return input.command;
  }
  const resolveExecutable = input.resolveExecutable ?? findExecutable;
  return (await resolveExecutable(input.command)) ?? input.command;
}
