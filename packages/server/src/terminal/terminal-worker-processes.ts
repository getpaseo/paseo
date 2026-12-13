import { readFile } from "node:fs/promises";
import { execCommand } from "../utils/spawn.js";
import {
  createSystemManagedProcessTable,
  type ManagedProcessCommandRunner,
  type ManagedProcessInspection,
} from "../server/managed-processes/managed-processes.js";

// POSIX terminal program birth times are compared as the strings `ps -o lstart` prints,
// so every reader must print them the same
// way: `ps` follows LC_TIME, and the worker, the daemon, the supervisor and the CLI can run
// under different locales. Every `ps` here runs under LC_ALL=C.

const PS_TIMEOUT_MS = 15_000;
const POSIX_LSTART_WIDTH = 24;

export interface ProcessTableEntry {
  pid: number;
  ppid: number;
  startedAt: string;
  // POSIX session id where `ps` reports one (Linux). macOS `ps` has no session column.
  sessionId: number | null;
}

export interface TerminalWorkerProcessInspector {
  /** True where the process table names each process's session (Linux). */
  readonly reportsSessions: boolean;
  readonly reportsBirthTimes: boolean;
  inspect(pid: number): Promise<ManagedProcessInspection>;
  /** One snapshot of every process, for walking descendants. Throws when it cannot be read. */
  listProcesses(): Promise<ProcessTableEntry[]>;
  /**
   * The environment a process was started with, as NAME=value entries; null when the process
   * is gone. Throws when it cannot be read. Only called where `reportsSessions` is true.
   */
  readEnvironment(pid: number): Promise<string[] | null>;
}

function createLocaleNeutralCommandRunner(): ManagedProcessCommandRunner {
  return {
    exec: (command, args) =>
      execCommand(command, args, {
        envMode: "internal",
        envOverlay: { LC_ALL: "C" },
        timeout: PS_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
      }).then(({ stdout, stderr }) => ({ stdout: String(stdout), stderr: String(stderr) })),
  };
}

export function createTerminalWorkerProcessInspector(
  options: { platform?: NodeJS.Platform; commandRunner?: ManagedProcessCommandRunner } = {},
): TerminalWorkerProcessInspector {
  const platform = options.platform ?? process.platform;
  const commandRunner = options.commandRunner ?? createLocaleNeutralCommandRunner();
  const table = createSystemManagedProcessTable({ platform, commandRunner });
  return {
    reportsSessions: platform === "linux",
    reportsBirthTimes: platform !== "win32",
    inspect: (pid) =>
      platform === "win32"
        ? Promise.resolve({
            status: "error",
            error: new Error("Windows terminal programs have no birth times"),
          })
        : table.inspect(pid),
    listProcesses: () =>
      platform === "win32" ? Promise.resolve([]) : listPosixProcesses(commandRunner, platform),
    readEnvironment: (pid) => readLinuxEnvironment(platform, pid),
  };
}

async function readLinuxEnvironment(
  platform: NodeJS.Platform,
  pid: number,
): Promise<string[] | null> {
  if (platform !== "linux") {
    throw new Error(`reading a process environment is not supported on ${platform}`);
  }
  let raw: string;
  try {
    raw = await readFile(`/proc/${pid}/environ`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return raw.split("\0").filter((entry) => entry.length > 0);
}

async function listPosixProcesses(
  commandRunner: ManagedProcessCommandRunner,
  platform: NodeJS.Platform,
): Promise<ProcessTableEntry[]> {
  const withSession = platform === "linux";
  const columns = withSession
    ? ["-o", "pid=", "-o", "ppid=", "-o", "sid=", "-o", "lstart="]
    : ["-o", "pid=", "-o", "ppid=", "-o", "lstart="];
  const { stdout } = await commandRunner.exec("ps", ["-A", "-ww", ...columns]);
  const entries: ProcessTableEntry[] = [];
  const leadingInts = withSession ? 3 : 2;
  for (const line of stdout.split("\n")) {
    const match = line.match(
      withSession ? /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/ : /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/,
    );
    if (!match) continue;
    const startedAt = match[leadingInts + 1].slice(0, POSIX_LSTART_WIDTH).trim();
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      sessionId: withSession ? Number(match[3]) : null,
      startedAt,
    });
  }
  if (entries.length === 0) {
    throw new Error("ps returned no processes");
  }
  return entries;
}

export interface ProcessTableIndex {
  readonly byPid: Map<number, ProcessTableEntry>;
  readonly childrenByParent: Map<number, ProcessTableEntry[]>;
  readonly bySessionId: Map<number, ProcessTableEntry[]>;
}

const processTableIndexCache = new WeakMap<readonly ProcessTableEntry[], ProcessTableIndex>();

export function getProcessTableIndex(snapshot: readonly ProcessTableEntry[]): ProcessTableIndex {
  const cached = processTableIndexCache.get(snapshot);
  if (cached) return cached;

  const byPid = new Map<number, ProcessTableEntry>();
  const childrenByParent = new Map<number, ProcessTableEntry[]>();
  const bySessionId = new Map<number, ProcessTableEntry[]>();

  for (let i = 0; i < snapshot.length; i += 1) {
    const entry = snapshot[i]!;
    if (!byPid.has(entry.pid)) {
      byPid.set(entry.pid, entry);
    }
    let siblings = childrenByParent.get(entry.ppid);
    if (!siblings) {
      siblings = [];
      childrenByParent.set(entry.ppid, siblings);
    }
    siblings.push(entry);

    if (entry.sessionId !== null) {
      let members = bySessionId.get(entry.sessionId);
      if (!members) {
        members = [];
        bySessionId.set(entry.sessionId, members);
      }
      members.push(entry);
    }
  }

  const index: ProcessTableIndex = { byPid, childrenByParent, bySessionId };
  processTableIndexCache.set(snapshot, index);
  return index;
}

/**
 * Every process below `rootPid` in the snapshot, plus (where the platform reports sessions)
 * every member of the session `rootPid` led and everything below those members. A PTY program
 * is a session leader, and the kernel keeps its pid reserved as the session id while any member
 * lives, so the session still names a HUP-ignoring job after the shell exits and the job is
 * reparented.
 */
export function collectDescendants(
  snapshot: readonly ProcessTableEntry[],
  rootPid: number,
): ProcessTableEntry[] {
  const { childrenByParent, bySessionId } = getProcessTableIndex(snapshot);
  const found = new Map<number, ProcessTableEntry>();
  const queue = [rootPid];
  const sessionMembers = bySessionId.get(rootPid);
  if (sessionMembers) {
    for (let i = 0; i < sessionMembers.length; i += 1) {
      const entry = sessionMembers[i]!;
      if (entry.pid !== rootPid) {
        found.set(entry.pid, entry);
        queue.push(entry.pid);
      }
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const parent = queue[head]!;
    const children = childrenByParent.get(parent);
    if (!children) continue;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      if (child.pid === rootPid || found.has(child.pid)) continue;
      found.set(child.pid, child);
      queue.push(child.pid);
    }
  }
  return Array.from(found.values());
}
