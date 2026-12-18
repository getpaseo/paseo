import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout } from "node:timers/promises";

const execFileAsync = promisify(execFile);

async function psField(pid: number, field: "stat" | "lstart" | "comm"): Promise<string> {
  const { stdout } = await execFileAsync("ps", ["-o", `${field}=`, "-p", String(pid)], {
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout.trim();
}

async function waitForField(pid: number, field: "comm" | "stat", expected: RegExp) {
  const deadline = Date.now() + 5000;
  while (!expected.test(await psField(pid, field))) {
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for pid ${pid} ${field} to match ${expected}`);
    await setTimeout(50);
  }
}

export async function goneProcessPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  return child.pid!;
}

interface UnclosableTerminalProgram {
  pid: number;
  /** Ends the program's parent, which lets the system reap the program. */
  release(): void;
}

/**
 * Leaves in the daemon's home the record a dead terminal worker leaves, naming one terminal
 * program that SIGKILL cannot remove: a zombie whose parent (an exec'd `sleep`) never waits for
 * it. A kill cleanup can only report it as still running. POSIX only.
 */
export async function plantUnclosableTerminalProgram(
  paseoHome: string,
): Promise<UnclosableTerminalProgram> {
  // The shell reaps any child that has exited whenever it finishes a builtin, so the program
  // reads fd 3 until we close it, which happens only once the shell has become `sleep`.
  const parent = spawn("/bin/sh", ["-c", "cat <&3 >/dev/null & echo $!; exec sleep 600 3<&-"], {
    stdio: ["ignore", "pipe", "ignore", "pipe"],
  });
  parent.unref();
  const release = () => {
    parent.stdio[3]?.destroy();
    if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
  };
  try {
    const pid = await new Promise<number>((resolve, reject) => {
      parent.once("error", reject);
      parent.stdout!.once("end", () => reject(new Error("Missing zombie PID")));
      parent.stdout!.once("data", (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
    });
    await waitForField(parent.pid!, "comm", /(^|\/)sleep$/);
    parent.stdio[3]!.destroy();
    await waitForField(pid, "stat", /^Z/);
    const workerPid = await goneProcessPid();
    const record = {
      recordId: "planted-record",
      pid: workerPid,
      bootId: null,
      createdAt: new Date().toISOString(),
      identity: { startedAt: "Thu Jan  1 00:00:00 1970", commandLine: "planted-worker" },
      protocolVersion: 1,
      paseoVersion: "0.0.0-test",
      socketPath: path.join(paseoHome, "planted-worker.sock"),
      secret: "planted-secret",
      terminals: [{ id: "planted-terminal", pid, startedAt: await psField(pid, "lstart") }],
    };
    await writeFile(
      path.join(paseoHome, "terminal-worker", `${workerPid}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { mode: 0o600 },
    );
    return { pid, release };
  } catch (error) {
    release();
    throw error;
  }
}
