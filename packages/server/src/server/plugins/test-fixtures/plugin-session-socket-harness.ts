import { type ChildProcess, fork } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Forks the test echo child process with advanced IPC serialization.
 */
export function forkEchoChild(): ChildProcess {
  return fork(fileURLToPath(new URL("./plugin-session-echo.cjs", import.meta.url)), [], {
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
}

/**
 * Waits for a forked child process to spawn and returns its PID.
 */
export async function waitForSpawn(child: ChildProcess): Promise<number> {
  await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
  if (child.pid === undefined) throw new Error("Child process has no pid");
  return child.pid;
}

/**
 * Yields two macrotask turns so pending IPC close/error callbacks flush.
 */
export async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}
