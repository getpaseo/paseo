import type { ChildProcess, StdioOptions } from "node:child_process";
import os from "node:os";

/**
 * libuv's spawn blocks the calling thread until the child has run chdir(cwd) and exec(). When
 * `cwd` is a workspace on a saturated filesystem (a bind mount under heavy writes), that chdir()
 * waits in uninterruptible I/O and the daemon's event loop waits with it. On POSIX, children
 * therefore start in "/" under a small `sh` launcher that enters `cwd` and then execs the
 * command, so the lookup happens after spawn has returned. A launcher that cannot enter `cwd` or
 * find the command reports it on a private fd before exec, and the caller sees the same `error`
 * and `close` events (or rejection) a direct spawn would give.
 */

export const NEUTRAL_SPAWN_CWD = "/";
const LAUNCHER_SHELL = "/bin/sh";
const EXEC_MARKER_PREFIX = "paseo-spawn-error:";

type LaunchErrorCode = "ENOENT" | "EACCES";

function launcherScript(markerFd: number, markerPrefix: string): string {
  const fail = (code: LaunchErrorCode, status: number) =>
    `{ printf '%s' '${markerPrefix}${code}' >&${markerFd}; exit ${status}; }`;
  return [
    "d=$1; shift",
    `cd -- "$d" 2>/dev/null || ${fail("ENOENT", 127)}`,
    "case $1 in",
    `  */*) [ -e "$1" ] || ${fail("ENOENT", 127)}`,
    `       { [ -d "$1" ] || [ ! -x "$1" ]; } && ${fail("EACCES", 126)} ;;`,
    `  *) command -v -- "$1" >/dev/null 2>&1 || ${fail("ENOENT", 127)} ;;`,
    "esac",
    `exec ${markerFd}>&-`,
    `exec "$@"`,
  ].join("\n");
}

/** Whether a spawn with this cwd goes through the launcher. */
export function usesNeutralCwdLaunch(
  cwd: string | URL | undefined,
  platform: NodeJS.Platform = process.platform,
): cwd is string {
  return (
    platform !== "win32" && typeof cwd === "string" && cwd.length > 0 && cwd !== NEUTRAL_SPAWN_CWD
  );
}

/** The argv Node itself runs for `shell`, which the launcher then execs. */
export function resolveTargetArgv(
  command: string,
  args: readonly string[],
  shell: boolean | string | undefined,
): string[] {
  if (!shell) return [command, ...args];
  const shellPath = typeof shell === "string" ? shell : LAUNCHER_SHELL;
  return [shellPath, "-c", [command, ...args].join(" ")];
}

type StdioEntry = Exclude<StdioOptions, string>[number];

function normalizeStdio(stdio: StdioOptions | undefined): StdioEntry[] {
  if (stdio === undefined) return ["pipe", "pipe", "pipe"];
  if (typeof stdio === "string") return [stdio, stdio, stdio];
  const entries = [...stdio];
  while (entries.length < 3) entries.push("pipe");
  return entries;
}

export interface NeutralCwdSpawnPlan {
  command: string;
  args: string[];
  stdio: StdioOptions;
  markerFd: number;
}

/** The launcher invocation for `targetArgv` in `cwd`, with a marker pipe after the caller's fds. */
export function planNeutralCwdSpawn(
  cwd: string,
  targetArgv: readonly string[],
  stdio: StdioOptions | undefined,
): NeutralCwdSpawnPlan | null {
  const entries = normalizeStdio(stdio);
  const markerFd = entries.length;
  // POSIX sh redirections only name single-digit descriptors.
  if (markerFd > 9) return null;
  return {
    command: LAUNCHER_SHELL,
    args: ["-c", launcherScript(markerFd, EXEC_MARKER_PREFIX), "paseo-spawn", cwd, ...targetArgv],
    stdio: [...entries, "pipe"],
    markerFd,
  };
}

function createLaunchError(code: LaunchErrorCode, command: string, args: readonly string[]) {
  const error: NodeJS.ErrnoException & { spawnargs?: string[] } = new Error(
    `spawn ${command} ${code}`,
  );
  error.code = code;
  error.errno = -os.constants.errno[code];
  error.syscall = `spawn ${command}`;
  error.path = command;
  error.spawnargs = [...args];
  return error;
}

function parseMarker(text: string): LaunchErrorCode | null {
  const index = text.indexOf(EXEC_MARKER_PREFIX);
  if (index === -1) return null;
  const code = text.slice(index + EXEC_MARKER_PREFIX.length, index + EXEC_MARKER_PREFIX.length + 6);
  return code === "ENOENT" || code === "EACCES" ? code : null;
}

const LIFECYCLE_EVENTS = new Set(["spawn", "exit", "close"]);

/**
 * Holds `spawn`, `exit` and `close` until the launcher's marker pipe closes. A clean close means
 * the command was exec'ed, and the held events replay. A marker replaces them with the `error`
 * and `close(errno, null)` a failed direct spawn emits, and clears `pid`.
 */
export function attachLaunchErrorMapping(
  child: ChildProcess,
  plan: NeutralCwdSpawnPlan,
  command: string,
  args: readonly string[],
): ChildProcess {
  const marker = child.stdio[plan.markerFd] as NodeJS.ReadableStream | null | undefined;
  if (!marker) return child;
  const originalEmit = child.emit.bind(child);
  const held: Array<[string, unknown[]]> = [];
  let state: "pending" | "failed" = "pending";
  let failure: (NodeJS.ErrnoException & { errno: number }) | null = null;
  let text = "";

  const restore = () => {
    child.emit = originalEmit as ChildProcess["emit"];
  };
  const emitFailure = () => {
    restore();
    if (!failure) return;
    originalEmit("error", failure);
    originalEmit("close", failure.errno, null);
  };

  child.emit = ((event: string | symbol, ...eventArgs: unknown[]) => {
    if (typeof event !== "string" || !LIFECYCLE_EVENTS.has(event)) {
      return originalEmit(event, ...eventArgs);
    }
    if (state === "pending") {
      held.push([event, eventArgs]);
    } else if (event === "close") {
      emitFailure();
    }
    return true;
  }) as ChildProcess["emit"];

  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    const code = parseMarker(text);
    if (!code) {
      restore();
      for (const [event, eventArgs] of held) originalEmit(event, ...eventArgs);
      return;
    }
    failure = createLaunchError(code, command, args) as NodeJS.ErrnoException & { errno: number };
    Object.defineProperty(child, "pid", { value: undefined, configurable: true });
    state = "failed";
    if (held.some(([event]) => event === "close")) emitFailure();
  };

  marker.setEncoding?.("utf8");
  marker.on("data", (chunk: string | Buffer) => {
    text += chunk.toString();
  });
  marker.on("end", settle);
  marker.on("close", settle);
  marker.on("error", settle);
  return child;
}

/** For buffered runs: the launch error a marker on stderr stands for, if any. */
export function readExecLaunchError(
  error: unknown,
  command: string,
  args: readonly string[],
): Error | null {
  if (typeof error !== "object" || error === null) return null;
  const { code, stderr } = error as { code?: unknown; stderr?: unknown };
  if (code !== 127 && code !== 126) return null;
  const launchCode = typeof stderr === "string" ? parseMarker(stderr) : null;
  if (!launchCode) return null;
  return Object.assign(createLaunchError(launchCode, command, args), { stdout: "", stderr: "" });
}

/** The launcher invocation for a buffered run; its marker goes to stderr. */
export function planNeutralCwdExec(cwd: string, targetArgv: readonly string[]) {
  return {
    command: LAUNCHER_SHELL,
    args: ["-c", launcherScript(2, EXEC_MARKER_PREFIX), "paseo-spawn", cwd, ...targetArgv],
  };
}
