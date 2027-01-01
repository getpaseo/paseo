import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { execCommand } from "./spawn.js";

const EXIT_POLL_MS = 500;

export interface ProcessIdentity {
  pid: number;
  birth: string;
}

/**
 * An identity for the running process `pid` that a later process reusing the pid cannot match.
 * Null when no such process runs (a zombie included) or its birth cannot be read.
 */
export async function readProcessBirth(pid: number): Promise<string | null> {
  try {
    return await (process.platform === "linux" ? readLinuxBirth(pid) : readPosixBirth(pid));
  } catch {
    return null;
  }
}

/** Whether a process identified earlier still runs. Cheap enough to poll. */
export async function isSameProcessRunning({ pid, birth }: ProcessIdentity): Promise<boolean> {
  if (process.platform === "linux") return (await readProcessBirth(pid)) === birth;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Resolves once the process is gone. Waiting does not keep this process running. */
export async function waitForProcessEnd(identity: ProcessIdentity): Promise<void> {
  while (await isSameProcessRunning(identity)) {
    await delay(EXIT_POLL_MS, undefined, { ref: false });
  }
}

async function readLinuxBirth(pid: number): Promise<string | null> {
  const [stat, bootId] = await Promise.all([
    readFile(`/proc/${pid}/stat`, "utf8"),
    readFile("/proc/sys/kernel/random/boot_id", "utf8"),
  ]);
  // The command name is parenthesized and may itself contain spaces and parentheses.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [state] = fields;
  const startTicks = fields[19];
  if (state === "Z" || state === "X" || !startTicks) return null;
  return `${bootId.trim()}:${startTicks}`;
}

async function readPosixBirth(pid: number): Promise<string | null> {
  const { stdout } = await execCommand("ps", ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], {
    envOverlay: { LC_ALL: "C", TZ: "UTC" },
  });
  const line = stdout.trim();
  const separator = line.search(/\s/);
  if (separator < 0 || line.startsWith("Z")) return null;
  return line.slice(separator).trim();
}
