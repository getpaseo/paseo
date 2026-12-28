import assert from "node:assert";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isolatedDaemonEnv } from "./daemon-env.ts";
import { terminateChild } from "./process.ts";

/**
 * Runs the dev supervisor entrypoint as a child of the test, with its own home.
 *
 * The daemon binds a free port and publishes it in its PID record, so no other test can take it
 * first. Pass `listen` only when the address must stay the same across a worker restart.
 */
export function startDevSupervisor(input: { paseoHome: string; listen?: string }) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "../server/scripts/supervisor-entrypoint.ts", "--dev"],
    {
      cwd: join(import.meta.dirname, "..", ".."),
      env: isolatedDaemonEnv({
        paseoHome: input.paseoHome,
        listen: input.listen ?? "127.0.0.1:0",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  assert(child.pid, "supervisor should have a pid");

  let recentOutput = "";
  const capture = (chunk: Buffer) => {
    recentOutput = (recentOutput + chunk.toString()).slice(-8000);
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  const hasExited = () => child.exitCode !== null || child.signalCode !== null;

  return {
    pid: child.pid,
    hasExited,
    kill: (signal: NodeJS.Signals) => void child.kill(signal),
    async logs(): Promise<string> {
      const durable = await readFile(join(input.paseoHome, "daemon.log"), "utf8").catch(() => "");
      return `${recentOutput}\n${durable}`;
    },
    dispose: () => terminateChild(child),
  };
}
