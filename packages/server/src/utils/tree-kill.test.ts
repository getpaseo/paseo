import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  killProcessTree,
  signalProcessTree,
  terminateWithTreeKill,
  type KillProcessTreeDeps,
  type TreeKillTarget,
} from "./tree-kill.js";

const pollIntervalMs = 50;

let tempDir: string | null = null;
let ownerProcess: ChildProcess | null = null;
let descendantPid: number | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  timeoutMs: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  async function poll(): Promise<void> {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error(message);
    await sleep(pollIntervalMs);
    return poll();
  }
  return poll();
}

async function readPidFileNumber(filePath: string): Promise<number | null> {
  try {
    const raw = (await readFile(filePath, "utf-8")).trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function killIfRunning(pid: number | null | undefined): void {
  if (!pid || !isProcessRunning(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Ignore cleanup races.
  }
}

function spawnOwnerWithDescendant(options: {
  childPidPath: string;
  detachedDescendant: boolean;
  ownerExitsOnSigterm?: boolean;
  descendantIgnoresSigterm?: boolean;
}): ChildProcess {
  const descendantOptions = options.detachedDescendant
    ? '{ detached: true, stdio: "ignore" }'
    : '{ stdio: "ignore" }';
  const childUnref = options.detachedDescendant ? "child.unref();" : "";
  const ownerSignalHandler = options.ownerExitsOnSigterm
    ? 'process.on("SIGTERM", () => process.exit(0));'
    : 'process.on("SIGTERM", () => {});';
  const descendantSignalHandler =
    options.descendantIgnoresSigterm === false ? "" : 'process.on("SIGTERM", () => {});';

  return spawn(
    process.execPath,
    [
      "-e",
      `
        const { spawn } = require("node:child_process");
        ${ownerSignalHandler}
        const child = spawn(process.execPath, [
          "-e",
          ${JSON.stringify(`
            const fs = require("node:fs");
            ${descendantSignalHandler}
            fs.writeFileSync(${JSON.stringify(options.childPidPath)}, String(process.pid));
            setInterval(() => {}, 1000);
          `)}
        ], ${descendantOptions});
        ${childUnref}
        setInterval(() => {}, 1000);
      `,
    ],
    { stdio: "ignore" },
  );
}

async function waitForFixtureReady(childPidPath: string): Promise<void> {
  await waitFor(
    async () => {
      descendantPid = await readPidFileNumber(childPidPath);
      return (
        isProcessRunning(ownerProcess?.pid ?? -1) &&
        descendantPid !== null &&
        isProcessRunning(descendantPid)
      );
    },
    5000,
    "owner descendant did not become running in time",
  );
}

async function expectOwnerAndDescendantStopped(message: string): Promise<void> {
  await waitFor(
    () => !isProcessRunning(ownerProcess?.pid ?? -1) && !isProcessRunning(descendantPid ?? -1),
    5000,
    message,
  );
}

afterEach(async () => {
  vi.useRealTimers();
  killIfRunning(ownerProcess?.pid);
  killIfRunning(descendantPid);
  ownerProcess = null;
  descendantPid = null;

  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("terminateWithTreeKill", () => {
  test.runIf(process.platform === "win32")(
    "kills Windows descendants through taskkill tree cleanup",
    async () => {
      tempDir = await mkdtemp(join(tmpdir(), "paseo-server-tree-kill-"));
      const childPidPath = join(tempDir, "descendant.pid");

      ownerProcess = spawnOwnerWithDescendant({
        childPidPath,
        detachedDescendant: false,
      });
      expect(ownerProcess.pid).toBeTypeOf("number");
      await waitForFixtureReady(childPidPath);

      const result = await terminateWithTreeKill(ownerProcess, {
        gracefulTimeoutMs: 2000,
        forceTimeoutMs: 2000,
      });

      // tree-kill uses taskkill /T /F on Windows, so the first signal is already forceful.
      expect(result).toBe("terminated");
      await expectOwnerAndDescendantStopped(
        "owner or Windows descendant survived terminateWithTreeKill",
      );
    },
  );

  test.runIf(process.platform !== "win32")(
    "force-kills descendants that started their own process group",
    async () => {
      tempDir = await mkdtemp(join(tmpdir(), "paseo-server-tree-kill-"));
      const childPidPath = join(tempDir, "descendant.pid");

      ownerProcess = spawnOwnerWithDescendant({
        childPidPath,
        detachedDescendant: true,
      });
      expect(ownerProcess.pid).toBeTypeOf("number");
      await waitForFixtureReady(childPidPath);

      const result = await terminateWithTreeKill(ownerProcess, {
        gracefulTimeoutMs: 100,
        forceTimeoutMs: 2000,
      });

      expect(result).toBe("killed");
      await expectOwnerAndDescendantStopped(
        "owner or separate-process-group descendant survived terminateWithTreeKill",
      );
    },
  );

  test.runIf(process.platform !== "win32")(
    "graceful process scope leaves a shared descendant running when the owner exits",
    async () => {
      tempDir = await mkdtemp(join(tmpdir(), "paseo-server-tree-kill-"));
      const childPidPath = join(tempDir, "descendant.pid");

      ownerProcess = spawnOwnerWithDescendant({
        childPidPath,
        detachedDescendant: false,
        ownerExitsOnSigterm: true,
        descendantIgnoresSigterm: false,
      });
      expect(ownerProcess.pid).toBeTypeOf("number");
      await waitForFixtureReady(childPidPath);

      const result = await terminateWithTreeKill(ownerProcess, {
        gracefulSignalScope: "process",
        gracefulTimeoutMs: 2000,
        forceTimeoutMs: 2000,
      });

      expect(result).toBe("terminated");
      await waitFor(
        () => !isProcessRunning(ownerProcess?.pid ?? -1),
        5000,
        "owner did not exit after the process-scoped graceful signal",
      );
      // A tree-scoped graceful signal also hits the descendant; give it time to die.
      await sleep(200);
      expect(isProcessRunning(descendantPid ?? -1)).toBe(true);
    },
  );

  test.runIf(process.platform !== "win32")(
    "process-scoped graceful timeout still force-kills the tree",
    async () => {
      tempDir = await mkdtemp(join(tmpdir(), "paseo-server-tree-kill-"));
      const childPidPath = join(tempDir, "descendant.pid");

      ownerProcess = spawnOwnerWithDescendant({
        childPidPath,
        detachedDescendant: false,
      });
      expect(ownerProcess.pid).toBeTypeOf("number");
      await waitForFixtureReady(childPidPath);

      const result = await terminateWithTreeKill(ownerProcess, {
        gracefulSignalScope: "process",
        gracefulTimeoutMs: 100,
        forceTimeoutMs: 2000,
      });

      expect(result).toBe("killed");
      await expectOwnerAndDescendantStopped(
        "owner or descendant survived the force path under process-scoped graceful shutdown",
      );
    },
  );

  test("removes its exit listener when force termination times out", async () => {
    vi.useFakeTimers();
    const target = createStubbornTarget();

    const resultPromise = terminateWithTreeKill(target, {
      gracefulTimeoutMs: 100,
      forceTimeoutMs: 50,
    });
    await vi.advanceTimersByTimeAsync(150);

    expect(await resultPromise).toBe("kill-timeout");
    expect(target.onceCalls).toBeGreaterThan(0);
    expect(target.activeListeners.size).toBe(0);
  });

  test("removes its exit listener when returning killed without forceTimeoutMs", async () => {
    vi.useFakeTimers();
    const target = createStubbornTarget();

    const resultPromise = terminateWithTreeKill(target, {
      gracefulTimeoutMs: 100,
    });
    await vi.advanceTimersByTimeAsync(100);

    expect(await resultPromise).toBe("killed");
    expect(target.onceCalls).toBeGreaterThan(0);
    expect(target.activeListeners.size).toBe(0);
  });

  test("removes its exit listener when onForceSignal throws", async () => {
    vi.useFakeTimers();
    const target = createStubbornTarget();

    const resultPromise = terminateWithTreeKill(target, {
      gracefulTimeoutMs: 100,
      forceTimeoutMs: 50,
      onForceSignal: () => {
        throw new Error("force hook failed");
      },
    });
    const assertion = expect(resultPromise).rejects.toThrow("force hook failed");
    await vi.advanceTimersByTimeAsync(100);

    await assertion;
    expect(target.onceCalls).toBeGreaterThan(0);
    expect(target.activeListeners.size).toBe(0);
  });
});

interface StubbornTarget extends TreeKillTarget {
  onceCalls: number;
  readonly activeListeners: Set<() => void>;
}

function createStubbornTarget(): StubbornTarget {
  const activeListeners = new Set<() => void>();
  return {
    exitCode: null,
    signalCode: null,
    onceCalls: 0,
    activeListeners,
    kill() {
      return true;
    },
    once(_event, listener) {
      this.onceCalls += 1;
      activeListeners.add(listener);
    },
    off(_event: "exit", listener: () => void) {
      activeListeners.delete(listener);
    },
  };
}

describe("signalProcessTree", () => {
  test.each([0, -1])("never invokes kill when pid is %s", async (pid) => {
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    await signalProcessTree(
      {
        pid,
        kill: (signal) => {
          signals.push(signal);
          return true;
        },
      },
      "SIGKILL",
    );
    expect(signals).toEqual([]);
  });
});

type ExecFile = NonNullable<KillProcessTreeDeps["execFile"]>;

describe("killProcessTree on Windows", () => {
  test.each([
    {
      label: "configured SystemRoot",
      env: { SystemRoot: "D:\\Windows" },
      expectedPath: "D:\\Windows\\System32\\taskkill.exe",
    },
    {
      label: "unset or blank SystemRoot fallback",
      env: { SystemRoot: "   ", SYSTEMROOT: "" },
      expectedPath: "C:\\Windows\\System32\\taskkill.exe",
    },
  ])(
    "runs System32 taskkill.exe with windowsHide and timeout ($label)",
    async ({ env, expectedPath }) => {
      const calls: Parameters<ExecFile>[] = [];
      const execFile: ExecFile = (...args) => {
        calls.push(args);
        args[3](null);
      };

      await killProcessTree(4242, "SIGKILL", {
        platform: "win32",
        env,
        execFile,
      });

      expect(calls).toEqual([
        [
          expectedPath,
          ["/pid", "4242", "/T", "/F"],
          { windowsHide: true, timeout: 5_000 },
          expect.any(Function),
        ],
      ]);
    },
  );

  test("treats taskkill exit code 128 as already exited", async () => {
    const notFound = Object.assign(new Error("process not found"), { code: 128 });
    const execFile: ExecFile = (_file, _args, _options, callback) => {
      callback(notFound);
    };

    await expect(
      killProcessTree(4242, "SIGKILL", { platform: "win32", execFile }),
    ).resolves.toBeUndefined();
  });

  test("rejects when timed-out taskkill reports code 128 with killed true", async () => {
    const timedOut = Object.assign(new Error("taskkill timed out"), { code: 128, killed: true });
    const execFile: ExecFile = (_file, _args, _options, callback) => {
      callback(timedOut);
    };

    await expect(killProcessTree(4242, "SIGKILL", { platform: "win32", execFile })).rejects.toBe(
      timedOut,
    );
  });

  test("rejects when taskkill fails so callers can fall back to the direct child", async () => {
    const failure = new Error("taskkill failed");
    const execFile: ExecFile = (_file, _args, _options, callback) => {
      callback(failure);
    };

    await expect(killProcessTree(4242, "SIGKILL", { platform: "win32", execFile })).rejects.toBe(
      failure,
    );
  });

  test.each([Number.NaN, 0, -1, 1.5])(
    "rejects invalid pid %s without spawning taskkill",
    async (invalidPid) => {
      const calls: Parameters<ExecFile>[] = [];
      const execFile: ExecFile = (...args) => {
        calls.push(args);
        args[3](null);
      };

      await expect(
        killProcessTree(invalidPid, "SIGKILL", { platform: "win32", execFile }),
      ).rejects.toThrow(`Invalid pid: ${invalidPid}`);
      expect(calls).toEqual([]);
    },
  );
});

describe("killProcessTree on POSIX", () => {
  test.runIf(process.platform !== "win32")(
    "terminates the target process and its descendants",
    async () => {
      tempDir = await mkdtemp(join(tmpdir(), "paseo-server-tree-kill-"));
      const childPidPath = join(tempDir, "descendant.pid");

      ownerProcess = spawnOwnerWithDescendant({
        childPidPath,
        detachedDescendant: false,
      });
      expect(ownerProcess.pid).toBeTypeOf("number");
      await waitForFixtureReady(childPidPath);

      await killProcessTree(ownerProcess.pid as number, "SIGKILL");

      await expectOwnerAndDescendantStopped(
        "owner or descendant survived killProcessTree on POSIX",
      );
    },
  );
});
