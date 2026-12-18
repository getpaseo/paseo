import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

export interface AttachProcess {
  stdout(): string;
  stderr(): string;
  /** Resolves with `[exitCode, signal]` once the process closes. */
  exited: Promise<[number | null, NodeJS.Signals | null]>;
  signal(signal: NodeJS.Signals): void;
  closeStdoutReader(): void;
  waitForStderr(text: string): Promise<void>;
  waitForStdout(text: string): Promise<void>;
  dispose(): Promise<void>;
}

/** Runs the CLI entry point as a child process with the given arguments. */
export function spawnAttach(input: {
  host: string;
  paseoHome: string;
  args: string[];
}): AttachProcess {
  const entry = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
  const child: ChildProcess = spawn(
    process.execPath,
    ["--conditions=source", "--import", "tsx", entry, "--host", input.host, ...input.args],
    {
      env: { ...process.env, NODE_NO_WARNINGS: "1", PASEO_HOME: input.paseoHome },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  const exited = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });

  return {
    stdout: () => stdout,
    stderr: () => stderr,
    exited,
    signal: (signal) => void child.kill(signal),
    closeStdoutReader: () => void child.stdout?.destroy(),
    waitForStderr: (text) => expect.poll(() => stderr, { timeout: 60_000 }).toContain(text),
    waitForStdout: (text) => expect.poll(() => stdout, { timeout: 60_000 }).toContain(text),
    async dispose() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await exited;
      }
    },
  };
}
