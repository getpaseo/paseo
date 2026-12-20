import assert from "node:assert";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Runs the dev supervisor entrypoint as a child of the test, with its own home. */
export function startDevSupervisor(input: { paseoHome: string; listen: string }) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "../server/scripts/supervisor-entrypoint.ts", "--dev"],
    {
      cwd: join(import.meta.dirname, "..", ".."),
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
        ),
        HOME: input.paseoHome,
        USERPROFILE: input.paseoHome,
        PASEO_HOME: input.paseoHome,
        PASEO_LISTEN: input.listen,
        PASEO_RELAY_ENABLED: "false",
        PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
        PASEO_DICTATION_ENABLED: "0",
        PASEO_VOICE_MODE_ENABLED: "0",
        CI: "true",
      },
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
    async dispose(): Promise<void> {
      if (hasExited()) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(forceKill);
    },
  };
}
