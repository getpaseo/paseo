import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve as resolvePath } from "node:path";
import {
  isWindowsCommandScript,
  windowsCommandLine,
  windowsCommandShell,
} from "@getpaseo/plugin/internal/windows-command";

export interface PreparedNodePtySpawnCommand {
  command: string;
  /**
   * `.cmd`/`.bat` targets on Windows resolve to a single pre-escaped `cmd.exe` command
   * line string instead of an argv array. `node-pty`'s own array quoting produces
   * MSVCRT/CommandLineToArgvW-safe quoting, whereas `cmd.exe` re-parses the whole line
   * and requires cmd.exe-metachar-aware escaping. Passing a string bypasses `node-pty`'s
   * array quoting (per `node-pty`'s `spawn` typings).
   */
  args: string[] | string;
}

// cmd.exe ends a command at a line break whatever the quoting, so the shared line builder refuses
// one. A terminal agent's initial prompt arrives as an argument and often spans lines; it still
// starts, with each line break as a space.
function joinPromptLines(argument: string): string {
  return argument.replace(/\r\n|\r|\n/g, " ");
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) {
      return false;
    }
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function createSpawnEnoentError(command: string): NodeJS.ErrnoException {
  const error = new Error(`spawn ${command} ENOENT`) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  error.syscall = "spawn";
  error.path = command;
  return error;
}

export interface AssertPosixCommandExecutableInput {
  command: string;
  cwd: string;
  env: Record<string, string>;
}

/**
 * On POSIX, `node-pty` spawns via `execve` inside its helper, so a missing program fails
 * asynchronously with exit code 1 (indistinguishable from a program like `false`).
 * Checking executability against the child's own `cwd` and `env.PATH` before spawning lets
 * `spawn()` fail synchronously with `ENOENT`.
 */
export function assertPosixCommandExecutable(input: AssertPosixCommandExecutableInput): void {
  const { command, cwd, env } = input;
  if (!command) {
    throw createSpawnEnoentError(command);
  }

  // A path-ish command is resolved by execve against the child's cwd, never PATH.
  if (command.includes("/")) {
    if (isExecutableFile(resolvePath(cwd, command))) {
      return;
    }
    throw createSpawnEnoentError(command);
  }

  // On POSIX, execvp reads the case-sensitive `PATH` variable (falling back to `/bin:/usr/bin`
  // when unset). An empty entry (e.g. `:/usr/bin`, `/usr/bin:`, or `""`) refers to cwd.
  const rawPath = Object.hasOwn(env, "PATH") ? env.PATH : "/bin:/usr/bin";
  for (const entry of rawPath.split(delimiter)) {
    if (isExecutableFile(resolvePath(cwd, entry, command))) {
      return;
    }
  }

  throw createSpawnEnoentError(command);
}

export interface PrepareNodePtySpawnCommandInput {
  command: string;
  args: readonly string[];
  env: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}

/**
 * Prepares `command` and `args` for `node-pty.spawn()`.
 * On Windows, `.cmd`/`.bat` scripts cannot be launched directly by ConPTY's `CreateProcess`;
 * they are routed through `cmd.exe /d /s /c <quoted-line>`.
 */
export function prepareNodePtySpawnCommand(
  input: PrepareNodePtySpawnCommandInput,
): PreparedNodePtySpawnCommand {
  const platform = input.platform ?? process.platform;
  if (platform === "win32" && isWindowsCommandScript(input.command, platform)) {
    const line = windowsCommandLine(input.command, input.args.map(joinPromptLines), {
      commandScript: true,
    });
    return {
      command: windowsCommandShell(input.env),
      args: `/d /s /c ${line}`,
    };
  }
  return {
    command: input.command,
    args: [...input.args],
  };
}
