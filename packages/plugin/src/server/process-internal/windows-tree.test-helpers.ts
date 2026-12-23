import { writeFile } from "node:fs/promises";
import path from "node:path";
import { spawnProcess } from "../process.js";
import { windowsPowerShellPath } from "./windows-tree.js";

export interface WindowsHandleProbe {
  checkSignaled(): Promise<boolean>;
  cleanup(): Promise<void>;
}

/**
 * Opens a SYNCHRONIZE | PROCESS_TERMINATE handle before teardown so WaitForSingleObject(handle, 0)
 * observes the real kernel signaled state rather than libuv's process.kill(pid, 0) /
 * GetExitCodeProcess, and cleanup stops only that exact kernel handle.
 */
export async function startWindowsHandleProbe(pid: number): Promise<WindowsHandleProbe> {
  const probeScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinWaitProbe {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr handle, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr handle);
}
"@
$h = [WinWaitProbe]::OpenProcess(0x00100001, $false, ${pid})
if ($h -eq [IntPtr]::Zero) {
  [Console]::Out.WriteLine("OPEN_FAILED")
  [Console]::Out.Flush()
  exit 1
}
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq "CHECK") {
    $wr = [WinWaitProbe]::WaitForSingleObject($h, 0)
    [Console]::Out.WriteLine($(if ($wr -eq 0) { "SIGNALED" } else { "UNSIGNALED:$wr" }))
    [Console]::Out.Flush()
  } elseif ($line -eq "CLEANUP") {
    $wr = [WinWaitProbe]::WaitForSingleObject($h, 0)
    if ($wr -ne 0) {
      if (-not [WinWaitProbe]::TerminateProcess($h, 1)) {
        [Console]::Out.WriteLine("CLEANUP_ERR:TERMINATE")
        [Console]::Out.Flush()
        [void][WinWaitProbe]::CloseHandle($h)
        exit 1
      }
      $wr = [WinWaitProbe]::WaitForSingleObject($h, 5000)
      if ($wr -ne 0) {
        [Console]::Out.WriteLine("CLEANUP_ERR:WAIT:$wr")
        [Console]::Out.Flush()
        [void][WinWaitProbe]::CloseHandle($h)
        exit 1
      }
    }
    [Console]::Out.WriteLine("CLEANED")
    [Console]::Out.Flush()
    break
  }
}
[void][WinWaitProbe]::CloseHandle($h)
`;
  const probe = spawnProcess(
    windowsPowerShellPath(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(probeScript, "utf16le").toString("base64"),
    ],
    { stdio: "pipe" },
  );
  const readLine = () =>
    new Promise<string>((resolve, reject) => {
      let buf = "";
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          probe.stdout.off("data", onData);
          probe.off("exit", onExit);
          resolve(buf.slice(0, nl).trim());
        }
      };
      const onExit = (code: number | null) => {
        probe.stdout.off("data", onData);
        reject(new Error(`handle probe exited early with code ${code}`));
      };
      probe.stdout.on("data", onData);
      probe.once("exit", onExit);
    });
  const ready = await readLine();
  if (ready !== "READY") {
    probe.kill();
    throw new Error(`handle probe failed to open PID ${pid}: ${ready}`);
  }
  return {
    async checkSignaled() {
      const replyPromise = readLine();
      probe.stdin.write("CHECK\n");
      const reply = await replyPromise;
      return reply === "SIGNALED";
    },
    async cleanup() {
      if (probe.exitCode !== null || probe.signalCode !== null) return;
      const replyPromise = readLine();
      const exited = new Promise<void>((resolve) => probe.once("exit", () => resolve()));
      probe.stdin.end("CLEANUP\n");
      const reply = await replyPromise;
      await exited;
      if (reply !== "CLEANED") {
        throw new Error(`handle probe cleanup failed for PID ${pid}: ${reply}`);
      }
    },
  };
}

/**
 * Writes a detached grandchild script that atomically publishes its PID file, plus the JS snippet
 * that spawns it and waits for that PID file before exiting the parent process.
 */
export async function writeDetachedGrandchildFixture(dir: string): Promise<{
  gcScript: string;
  pidFile: string;
  spawnAndExitSnippet: string;
}> {
  const gcScript = path.join(dir, "grandchild.cjs");
  const pidFile = path.join(dir, "grandchild.pid");
  await writeFile(
    gcScript,
    `const { renameSync, writeFileSync } = require("node:fs");
const tmp = process.argv[2] + ".tmp";
writeFileSync(tmp, String(process.pid));
renameSync(tmp, process.argv[2]);
setInterval(() => {}, 1000);
`,
  );
  const spawnAndExitSnippet = `const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const gc = spawn(process.execPath, [${JSON.stringify(gcScript)}, ${JSON.stringify(pidFile)}], {
  stdio: "ignore",
  detached: true,
});
gc.unref();
const wait = setInterval(() => {
  if (existsSync(${JSON.stringify(pidFile)})) {
    clearInterval(wait);
    process.exit(0);
  }
}, 10);`;
  return { gcScript, pidFile, spawnAndExitSnippet };
}
