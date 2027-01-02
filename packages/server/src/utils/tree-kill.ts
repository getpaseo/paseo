import { execFile } from "node:child_process";
import path from "node:path";

const WINDOWS_TASKKILL_TIMEOUT_MS = 5_000;

export interface KillProcessTreeDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execFile?: (
    file: string,
    args: readonly string[],
    options: { windowsHide: boolean; timeout: number },
    callback: (error: Error | null) => void,
  ) => void;
}

function windowsTaskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  // Resolve by install path so CreateProcessW does not search CWD or depend on caller PATH.
  const systemRoot = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "taskkill.exe");
}

function isTaskkillAlreadyExited(error: Error): boolean {
  if ("killed" in error && error.killed === true) return false;
  return "code" in error && error.code === 128;
}

/**
 * Ends `pid` and its descendants. On Windows, `taskkill.exe` runs with `windowsHide` so a
 * console-less daemon or supervisor does not flash a console window (tree-kill's `exec` omits it).
 */
export async function killProcessTree(
  pid: number,
  signal: NodeJS.Signals = "SIGKILL",
  deps: KillProcessTreeDeps = {},
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid pid: ${pid}`);
  }
  if ((deps.platform ?? process.platform) === "win32") {
    const run = deps.execFile ?? execFile;
    await new Promise<void>((resolve, reject) => {
      run(
        windowsTaskkillPath(deps.env),
        ["/pid", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: WINDOWS_TASKKILL_TIMEOUT_MS },
        (error) => {
          if (!error || isTaskkillAlreadyExited(error)) resolve();
          else reject(error);
        },
      );
    });
    return;
  }
  const { default: treeKill } = await import("tree-kill");
  await new Promise<void>((resolve, reject) => {
    treeKill(pid, signal, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export interface TreeKillTarget {
  pid?: number;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once?(event: "exit", listener: () => void): unknown;
  off?(event: "exit", listener: () => void): unknown;
}

export interface TerminateWithTreeKillOptions {
  gracefulSignal?: NodeJS.Signals;
  forceSignal?: NodeJS.Signals;
  gracefulTimeoutMs: number;
  forceTimeoutMs?: number;
  onForceSignal?: () => void;
  /** Only set for a process spawned as the leader of its own POSIX process group. */
  ownsProcessGroup?: boolean;
  /** Signal only the owned POSIX process group, without enumerating descendants. */
  processGroupOnly?: boolean;
  /**
   * Scope of the graceful signal. `"tree"` (the default) walks descendants;
   * `"process"` signals only the direct child, for a launcher that shares
   * descendants with other owners. The force path still kills the tree.
   */
  gracefulSignalScope?: "tree" | "process";
}

export type TerminateWithTreeKillResult =
  | "already-exited"
  | "terminated"
  | "killed"
  | "kill-timeout";

// Injection seam: production wires terminateWithTreeKill; tests wire a fake that
// records which children were terminated as observable state.
export type ProcessTerminator = (
  child: TreeKillTarget,
  options: TerminateWithTreeKillOptions,
) => Promise<TerminateWithTreeKillResult>;

export async function terminateWithTreeKill(
  child: TreeKillTarget,
  options: TerminateWithTreeKillOptions,
): Promise<TerminateWithTreeKillResult> {
  const processGroupId =
    options.ownsProcessGroup && child.pid !== undefined && child.pid > 1 ? child.pid : undefined;
  const launcherExited = isProcessExited(child);
  if (launcherExited && (processGroupId === undefined || !signalGroup(processGroupId, 0))) {
    return "already-exited";
  }

  const exitWaiter = createExitWaiter(child, processGroupId);
  try {
    const gracefulSignal = options.gracefulSignal ?? "SIGTERM";
    if (options.gracefulSignalScope === "process") {
      signalDirectChild(child, gracefulSignal);
    } else if ((launcherExited || options.processGroupOnly) && processGroupId !== undefined) {
      signalGroup(processGroupId, gracefulSignal);
    } else {
      await signalProcessTree(child, gracefulSignal);
    }
    if (await exitWaiter.wait(options.gracefulTimeoutMs)) {
      return "terminated";
    }

    options.onForceSignal?.();
    const forceSignal = options.forceSignal ?? "SIGKILL";
    if (!options.processGroupOnly || processGroupId === undefined) {
      await signalProcessTree(child, forceSignal);
    }
    if (processGroupId !== undefined) {
      // The tree walk loses sight of children once their launcher exits.
      signalGroup(processGroupId, forceSignal);
    }
    if (options.forceTimeoutMs === undefined) {
      return "killed";
    }
    return (await exitWaiter.wait(options.forceTimeoutMs)) ? "killed" : "kill-timeout";
  } finally {
    exitWaiter.dispose();
  }
}

interface ExitWaiter {
  wait(timeoutMs: number): Promise<boolean>;
  dispose(): void;
}

function createExitWaiter(child: TreeKillTarget, processGroupId: number | undefined): ExitWaiter {
  if (processGroupId !== undefined) {
    return {
      wait: (timeoutMs) => waitForProcessGroupExit(processGroupId, timeoutMs),
      dispose: () => undefined,
    };
  }
  return createProcessExitWaiter(child);
}

function signalGroup(groupId: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-groupId, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // macOS reports EPERM for a process group whose remaining members are zombies.
    if (code === "ESRCH" || (process.platform === "darwin" && code === "EPERM")) return false;
    throw error;
  }
}

async function waitForProcessGroupExit(groupId: number, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (signalGroup(groupId, 0)) {
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, remainingMs)));
  }
  return true;
}

export function signalProcessTree(child: TreeKillTarget, signal: NodeJS.Signals): Promise<void> {
  if (isProcessExited(child)) {
    return Promise.resolve();
  }

  const pid = child.pid;
  if (typeof pid !== "number") {
    signalDirectChild(child, signal);
    return Promise.resolve();
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve();
  }

  return killProcessTree(pid, signal).catch(() => {
    signalDirectChild(child, signal);
  });
}

function signalDirectChild(child: TreeKillTarget, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // Ignore cleanup races.
  }
}

function isProcessExited(child: TreeKillTarget): boolean {
  return (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  );
}

function createProcessExitWaiter(child: TreeKillTarget): ExitWaiter {
  if (isProcessExited(child)) {
    return { wait: () => Promise.resolve(true), dispose: () => undefined };
  }
  if (!child.once) {
    const neverExits = new Promise<void>(() => undefined);
    return {
      wait: (timeoutMs) => waitForExitOrTimeout(neverExits, timeoutMs),
      dispose: () => undefined,
    };
  }

  let settled = false;
  let onExit: (() => void) | null = null;
  const exitPromise = new Promise<void>((resolve) => {
    onExit = () => {
      settled = true;
      resolve();
    };
    child.once?.("exit", onExit);
  });

  return {
    wait: (timeoutMs) => waitForExitOrTimeout(exitPromise, timeoutMs),
    dispose: () => {
      if (!settled && onExit) {
        settled = true;
        child.off?.("exit", onExit);
      }
    },
  };
}

async function waitForExitOrTimeout(
  exitPromise: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      exitPromise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
