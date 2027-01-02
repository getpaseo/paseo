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

export interface ResolveTerminalCommandOptions {
  platform?: NodeJS.Platform;
  resolveExecutable?: (name: string) => Promise<string | null>;
}

/**
 * Resolves a profile command (e.g. `claude`) on Windows PATH/PATHEXT so the PTY backend receives
 * the real executable or `.cmd`/`.bat` path. On POSIX and when unresolved, returns the command
 * unchanged so the PTY backend enforces executability or reports the error directly.
 */
export async function resolveTerminalCommand(
  command: string,
  options: ResolveTerminalCommandOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return command;
  }
  const resolveExecutable = options.resolveExecutable ?? findExecutable;
  return (await resolveExecutable(command)) ?? command;
}
