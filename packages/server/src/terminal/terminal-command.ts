import { win32 } from "node:path";
import { resolveWindowsExecutableForSpawn } from "../executable-resolution/executable-resolution.js";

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
  cwd?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  resolveExecutable?: (
    name: string,
    env?: Record<string, string | undefined>,
  ) => Promise<string | null>;
}

/**
 * Resolves a profile command (e.g. `claude`) on Windows against the terminal's own `cwd` and
 * `env` (PATH/PATHEXT/LOCALAPPDATA) so the PTY backend receives the real executable or
 * `.cmd`/`.bat` path instead of letting ConPTY fall back to the worker's PATH. On POSIX, returns
 * the command unchanged so the PTY backend resolves and validates it directly.
 */
export async function resolveTerminalCommand(input: ResolveTerminalCommandInput): Promise<string> {
  const platform = input.platform ?? process.platform;
  if (platform !== "win32") {
    return input.command;
  }
  // ConPTY resolves a bare name on the worker's Path before applying the
  // terminal's environment. Resolve explicit relative paths against the
  // terminal's cwd, then resolve the target against the terminal's env.
  const target =
    input.cwd && /[\\/]/.test(input.command)
      ? win32.resolve(input.cwd, input.command)
      : input.command;
  const resolved = input.resolveExecutable
    ? await input.resolveExecutable(target, input.env)
    : await resolveWindowsExecutableForSpawn(target, input.env);
  if (!resolved) {
    throw new TerminalCommandNotFoundError(input.command);
  }
  return resolved;
}
