import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import treeKill from "tree-kill";

export interface TreeKillTarget {
  pid?: number;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once?(event: "exit", listener: () => void): unknown;
}

export interface TerminateWithTreeKillOptions {
  gracefulSignal?: NodeJS.Signals;
  forceSignal?: NodeJS.Signals;
  gracefulTimeoutMs: number;
  forceTimeoutMs?: number;
  onForceSignal?: () => void;
  /** Only set for a process spawned as the leader of its own POSIX process group. */
  ownsProcessGroup?: boolean;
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

  const waitForExit = createExitWaiter(child, processGroupId);

  const gracefulSignal = options.gracefulSignal ?? "SIGTERM";
  if (launcherExited && processGroupId !== undefined) {
    signalGroup(processGroupId, gracefulSignal);
  } else {
    await signalProcessTree(child, gracefulSignal);
  }
  if (await waitForExit(options.gracefulTimeoutMs)) {
    return "terminated";
  }

  options.onForceSignal?.();
  const forceSignal = options.forceSignal ?? "SIGKILL";
  await signalProcessTree(child, forceSignal);
  if (processGroupId !== undefined) {
    // The tree walk loses sight of children once their launcher exits.
    signalGroup(processGroupId, forceSignal);
  }
  if (options.forceTimeoutMs === undefined) {
    return "killed";
  }
  return (await waitForExit(options.forceTimeoutMs)) ? "killed" : "kill-timeout";
}

function createExitWaiter(
  child: TreeKillTarget,
  processGroupId: number | undefined,
): (timeoutMs: number) => Promise<boolean> {
  if (processGroupId !== undefined) {
    return (timeoutMs) => waitForProcessGroupExit(processGroupId, timeoutMs);
  }
  const exitPromise = waitForProcessExit(child);
  return (timeoutMs) => waitForExitOrTimeout(exitPromise, timeoutMs);
}

function signalGroup(groupId: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-groupId, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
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

interface PosixProcess {
  pid: number;
  parentPid: number;
  groupId: number;
  state: string;
  startedAt: string;
}

const execFileAsync = promisify(execFile);

export async function readPosixProcessTable(timeoutMs: number): Promise<PosixProcess[]> {
  const { stdout } = await execFileAsync(
    "ps",
    ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat=", "-o", "lstart="],
    {
      env: { ...process.env, LC_ALL: "C" },
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  return stdout
    .trim()
    .split("\n")
    .map((line) => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/);
      if (!match) throw new Error("Cannot read process identity from ps");
      return {
        pid: Number(match[1]),
        parentPid: Number(match[2]),
        groupId: Number(match[3]),
        state: match[4],
        startedAt: match[5],
      };
    });
}

/** Retains ownership across retries, when a tool may have already been reparented. */
export class CapturedProcessDescendants {
  private readonly startedByPid = new Map<number, string>();
  private readonly groupLeaderStarts = new Map<number, string>();

  constructor(
    private readonly effects: {
      readProcessTable?: typeof readPosixProcessTable;
      signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
    } = {},
  ) {}

  async capture(child: TreeKillTarget): Promise<void> {
    if (process.platform === "win32" || !child.pid || isProcessExited(child)) return;
    const pid = child.pid;
    const snapshot = await (this.effects.readProcessTable ?? readPosixProcessTable)(750);
    // The snapshot can contain live tools even if their parent exited while ps was running.
    const root = snapshot.find((entry) => entry.pid === pid);
    if (root?.groupId === pid) this.rememberProcess(root);
    this.rememberDescendants(snapshot, [pid]);
  }

  async confirmExit(timeoutMs: number): Promise<void> {
    if (this.startedByPid.size === 0) return;
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new Error("Tool processes did not exit after SIGKILL");

      const snapshot = await (this.effects.readProcessTable ?? readPosixProcessTable)(remaining);
      this.forgetMissingOrReusedGroups(snapshot);
      const survivors = snapshot.filter((entry) => this.isOwnedAndRunning(entry));
      if (survivors.length === 0) {
        this.startedByPid.clear();
        this.groupLeaderStarts.clear();
        return;
      }
      // A surviving tool can have forked during graceful shutdown.
      this.rememberDescendants(
        snapshot,
        survivors.map(({ pid }) => pid),
      );
      for (const entry of snapshot) {
        if (!this.isOwnedAndRunning(entry)) continue;
        this.rememberProcess(entry);
        try {
          (this.effects.signalProcess ?? process.kill)(entry.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      await sleep(25);
    }
  }

  private isOwnedAndRunning(entry: PosixProcess): boolean {
    // A child can retain its process group after the captured leader exits and it is reparented.
    return (
      !entry.state.startsWith("Z") &&
      (this.startedByPid.get(entry.pid) === entry.startedAt ||
        this.groupLeaderStarts.has(entry.groupId))
    );
  }

  private forgetMissingOrReusedGroups(snapshot: PosixProcess[]): void {
    if (this.groupLeaderStarts.size === 0) return;
    const groupIds = new Set(snapshot.map((entry) => entry.groupId));
    for (const groupId of this.groupLeaderStarts.keys()) {
      if (!groupIds.has(groupId)) this.groupLeaderStarts.delete(groupId);
    }
    for (const { pid, startedAt } of snapshot) {
      const leaderStart = this.groupLeaderStarts.get(pid);
      if (leaderStart !== undefined && leaderStart !== startedAt) {
        this.groupLeaderStarts.delete(pid);
      }
    }
  }

  private rememberProcess(entry: PosixProcess): void {
    this.startedByPid.set(entry.pid, entry.startedAt);
    // Claim a group only through its captured leader. Non-leaders can share the daemon's group.
    if (entry.groupId === entry.pid) this.groupLeaderStarts.set(entry.groupId, entry.startedAt);
  }

  private rememberDescendants(snapshot: PosixProcess[], roots: number[]): void {
    const children = new Map<number, PosixProcess[]>();
    for (const entry of snapshot) {
      const siblings = children.get(entry.parentPid);
      if (siblings) siblings.push(entry);
      else children.set(entry.parentPid, [entry]);
    }
    const visited = new Set(roots);
    const queue = [...roots];
    for (const parentPid of queue) {
      for (const child of children.get(parentPid) ?? []) {
        if (visited.has(child.pid)) continue;
        visited.add(child.pid);
        queue.push(child.pid);
        this.rememberProcess(child);
      }
    }
  }
}

export function signalProcessTree(child: TreeKillTarget, signal: NodeJS.Signals): Promise<void> {
  if (isProcessExited(child)) {
    return Promise.resolve();
  }

  const pid = child.pid;
  if (typeof pid !== "number" || pid <= 0) {
    signalDirectChild(child, signal);
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    treeKill(pid, signal, (error) => {
      if (error) {
        signalDirectChild(child, signal);
      }
      resolve();
    });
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

function waitForProcessExit(child: TreeKillTarget): Promise<void> {
  if (isProcessExited(child)) {
    return Promise.resolve();
  }
  if (!child.once) {
    return new Promise(() => undefined);
  }

  return new Promise((resolve) => {
    child.once?.("exit", resolve);
  });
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
