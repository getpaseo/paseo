import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// electron-builder's NSIS installer asks PowerShell whether the app is still running before it
// installs. In Windows PowerShell 5.1 `.Count` on a single CimInstance is `$null`, so one
// running process looked like none, and a silent update installed over a running app and
// failed (getpaseo/paseo#13138, electron-userland/electron-builder#10454). patches/ wraps the
// pipeline in `@(...)`.
const requireFromTest = createRequire(import.meta.url);
const templatePath = join(
  dirname(requireFromTest.resolve("app-builder-lib/package.json")),
  "templates",
  "nsis",
  "include",
  "allowOnlyOneInstallerInstance.nsh",
);

/** The PowerShell script the installer runs for FIND_PROCESS, with NSIS escapes resolved. */
function readFindProcessScript(installDirectory: string): string {
  const template = readFileSync(templatePath, "utf8");
  const macro = template.slice(template.indexOf("!macro FIND_PROCESS"));
  const command = /nsExec::Exec `"\$PowerShellPath" [^`]*? -C "(.*)"`/.exec(macro)?.[1];
  if (!command) {
    throw new Error("FIND_PROCESS no longer runs a PowerShell script");
  }
  return command.replaceAll("$INSTDIR", installDirectory).replaceAll("$$", "$");
}

describe("installer process detection", () => {
  it("counts the pipeline as an array so one running process is still found", () => {
    expect(readFindProcessScript("C:\\Paseo")).toContain("@(Get-CimInstance");
  });
});

describe.runIf(process.platform === "win32")("installer process detection in PowerShell", () => {
  const children: ChildProcess[] = [];
  const directories: string[] = [];

  afterEach(async () => {
    // Windows keeps an executable locked until its process has exited.
    await Promise.all(children.splice(0).map(stopChild));
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function stopChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      child.once("exit", () => resolve());
      child.kill();
    });
  }

  async function installDirectoryWithRunning(count: number): Promise<string> {
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "paseo-installer-")));
    directories.push(directory);
    const executable = join(directory, basename(process.execPath));
    copyFileSync(process.execPath, executable);
    for (let index = 0; index < count; index += 1) {
      const child = spawn(executable, ["-e", "setTimeout(() => {}, 120000)"], {
        stdio: "ignore",
      });
      children.push(child);
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
    }
    return directory;
  }

  function findProcessExitCode(installDirectory: string): number | null {
    const windowsPowerShell = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    return spawnSync(
      windowsPowerShell,
      ["-NoProfile", "-NonInteractive", "-C", readFindProcessScript(installDirectory)],
      { windowsHide: true },
    ).status;
  }

  /** Spawned processes can take a moment to appear in the CIM process table. */
  function findProcessExitCodeOnceItSettles(installDirectory: string, expected: number) {
    const deadline = Date.now() + 15_000;
    let actual = findProcessExitCode(installDirectory);
    while (actual !== expected && Date.now() < deadline) {
      actual = findProcessExitCode(installDirectory);
    }
    return actual;
  }

  it.each([
    { running: 0, exitCode: 1 },
    { running: 1, exitCode: 0 },
    { running: 2, exitCode: 0 },
  ])(
    "exits $exitCode when $running processes run from the install directory",
    async ({ running, exitCode }) => {
      const directory = await installDirectoryWithRunning(running);

      expect(findProcessExitCodeOnceItSettles(directory, exitCode)).toBe(exitCode);
    },
    60_000,
  );
});
