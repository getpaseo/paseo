import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { createProcessLauncher, type ProcessLauncher } from "./index.js";
import { isProcessGoneOrZombie, waitUntil } from "./internal/test-helpers.js";

const isLinux = process.platform === "linux";

describe.runIf(isLinux)("ProcessLauncher crash recovery & fault tolerance", () => {
  const launchers: ProcessLauncher[] = [];
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await Promise.all(launchers.splice(0).map((launcher) => launcher.close()));
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recovers transparently after unexpected helper SIGKILL and cleans up in-flight grandchildren", async () => {
    const launcher = createProcessLauncher({ mode: "proxy" });
    launchers.push(launcher);
    await launcher.start();

    const firstHelperPid = launcher.helperPid!;
    expect(firstHelperPid).toBeGreaterThan(0);

    // Start a long-running detached command so it is live when the helper dies.
    const child = launcher.spawn("sh", ["-c", "echo started; exec sleep 60"], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    await new Promise<void>((resolve, reject) => {
      child.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("started")) {
          resolve();
        }
      });
      child.once("error", reject);
    });

    const grandchildPid = child.pid!;
    expect(grandchildPid).toBeGreaterThan(0);

    const events: string[] = [];
    const settled = new Promise<void>((resolve) => {
      child.on("error", () => events.push("error"));
      child.on("close", () => {
        events.push("close");
        resolve();
      });
    });

    // Kill the helper unexpectedly with SIGKILL.
    process.kill(firstHelperPid, "SIGKILL");
    await settled;

    expect(events).toEqual(["error", "close"]);

    // In-flight grandchild must be reaped so it does not leak as an orphan.
    await waitUntil(
      () => isProcessGoneOrZombie(grandchildPid),
      5_000,
      `in-flight grandchild ${grandchildPid} to exit after helper crash`,
    );

    // The very next spawn must transparently boot a fresh helper with a new PID.
    const recovery = await launcher.execFile("sh", ["-c", "echo recovered:$PPID"]);
    const secondHelperPid = launcher.helperPid!;
    expect(secondHelperPid).toBeGreaterThan(0);
    expect(secondHelperPid).not.toBe(firstHelperPid);
    expect(recovery.stdout.trim()).toBe(`recovered:${secondHelperPid}`);
  });

  test("reaps helper and detached grandchild when daemon is SIGKILLed unexpectedly", async () => {
    const indexUrl = pathToFileURL(path.resolve(import.meta.dirname, "index.ts")).href;
    const daemonScript = `
      const { createProcessLauncher } = await import(${JSON.stringify(indexUrl)});
      const launcher = createProcessLauncher({ mode: "proxy" });
      await launcher.start();
      const child = launcher.spawn("sh", ["-c", "echo alive; exec sleep 60"], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      await new Promise((resolve, reject) => {
        child.stdout.on("data", (c) => {
          if (c.toString("utf8").includes("alive")) resolve();
        });
        child.once("error", reject);
      });
      // Also spawn a detached command whose leader exits immediately while a background
      // grandchild remains alive in that detached process group.
      const bgLeader = launcher.spawn("sh", ["-c", "sleep 60 </dev/null >/dev/null 2>&1 & echo $!"], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let bgOut = "";
      bgLeader.stdout.on("data", (c) => { bgOut += c.toString("utf8"); });
      await new Promise((resolve, reject) => {
        bgLeader.once("error", reject);
        bgLeader.once("close", () => resolve());
      });
      const escapedChildPid = Number(bgOut.trim());
      process.stdout.write(JSON.stringify({ helperPid: launcher.helperPid, childPid: child.pid, escapedChildPid }) + "\\n");
      setInterval(() => {}, 60_000);
    `;

    const fakeDaemon = nodeSpawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", daemonScript],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let pids: { helperPid: number; childPid: number; escapedChildPid: number } | null = null;
    try {
      let stdout = "";
      pids = await new Promise<{ helperPid: number; childPid: number; escapedChildPid: number }>(
        (resolve, reject) => {
          fakeDaemon.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
            const line = stdout.split("\n")[0]?.trim();
            if (line && line.startsWith("{") && line.endsWith("}")) {
              resolve(
                JSON.parse(line) as {
                  helperPid: number;
                  childPid: number;
                  escapedChildPid: number;
                },
              );
            }
          });
          fakeDaemon.once("error", reject);
          fakeDaemon.once("exit", (code, signal) => {
            reject(
              new Error(
                `Fake daemon exited before reporting PIDs (code=${code}, signal=${signal})`,
              ),
            );
          });
        },
      );

      const reported = pids;
      expect(reported.helperPid).toBeGreaterThan(0);
      expect(reported.childPid).toBeGreaterThan(0);
      expect(reported.escapedChildPid).toBeGreaterThan(0);

      // Simulate daemon crash / OOM with SIGKILL.
      process.kill(fakeDaemon.pid!, "SIGKILL");
      await new Promise<void>((resolve) => fakeDaemon.once("close", () => resolve()));

      // Helper, live detached child, AND surviving background child whose leader already exited must all exit.
      await waitUntil(
        () =>
          isProcessGoneOrZombie(reported.helperPid) &&
          isProcessGoneOrZombie(reported.childPid) &&
          isProcessGoneOrZombie(reported.escapedChildPid),
        5_000,
        `helper ${reported.helperPid}, child ${reported.childPid}, and escaped child ${reported.escapedChildPid} to exit`,
      );
    } finally {
      if (fakeDaemon.exitCode === null && fakeDaemon.signalCode === null) {
        try {
          fakeDaemon.kill("SIGKILL");
        } catch {
          // Ignore cleanup race.
        }
      }
      if (pids) {
        for (const pid of [pids.escapedChildPid, pids.childPid, pids.helperPid]) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Ignore.
          }
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Ignore.
          }
        }
      }
    }
  });

  test("recovers transparently when the 0700 Unix socket directory is deleted on disk", async () => {
    const socketBaseDir = makeTempDir("pl-sweep-");
    const launcher = createProcessLauncher({ mode: "proxy", socketBaseDir });
    launchers.push(launcher);
    await launcher.start();

    const firstHelperPid = launcher.helperPid!;
    const beforeDirs = fs.readdirSync(socketBaseDir).filter((name) => name.startsWith("pl-"));
    expect(beforeDirs.length).toBe(1);

    // Simulate systemd-tmpfiles / tmpreaper deleting the socket directory while running.
    for (const dirName of beforeDirs) {
      fs.rmSync(path.join(socketBaseDir, dirName), { recursive: true, force: true });
    }

    // Subsequent spawn with early stdin write must detect the missing socket, rotate to a fresh helper + socket,
    // preserve queued stdin input across the retry, and succeed.
    const catChild = launcher.spawn("cat", [], { stdio: ["pipe", "pipe", "pipe"] });
    catChild.stdin?.end("preserved-across-socket-retry\n");
    const catOut = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      catChild.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
      catChild.once("error", reject);
      catChild.once("close", (code) => {
        if (code === 0) {
          resolve(Buffer.concat(chunks).toString("utf8"));
        } else {
          reject(new Error(`cat exited with ${code}`));
        }
      });
    });
    expect(catOut).toBe("preserved-across-socket-retry\n");

    const result = await launcher.execFile("sh", ["-c", "echo recovered-socket:$PPID"]);
    const secondHelperPid = launcher.helperPid!;
    expect(secondHelperPid).toBeGreaterThan(0);
    expect(secondHelperPid).not.toBe(firstHelperPid);
    expect(result.stdout.trim()).toBe(`recovered-socket:${secondHelperPid}`);

    const afterDirs = fs.readdirSync(socketBaseDir).filter((name) => name.startsWith("pl-"));
    expect(afterDirs.length).toBe(1);
    const mode = fs.statSync(path.join(socketBaseDir, afterDirs[0]!)).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  test("retires stalled helper on spawn timeout, rotates next spawn, and kills late-arriving abandoned PID", async () => {
    const latePidFile = path.join(makeTempDir("pl-stall-"), "late.pid");
    // The timeout also bounds how long a healthy helper may take to start, which on a loaded
    // machine is far more than the stall itself needs.
    const responseTimeoutMs = 2_000;
    // Slow helper: spawns the command only after the daemon has given up on it.
    const slowHelperScript = `
      const cp = require("node:child_process");
      let socketPath = null;
      process.on("message", (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "init") {
          socketPath = msg.socketPath;
          process.send({ type: "ready", pid: process.pid });
          return;
        }
        if (msg.type === "close") {
          process.exit(0);
        }
        if (msg.type === "spawn") {
          setTimeout(() => {
            const child = cp.spawn(msg.command, msg.args, {
              cwd: msg.cwd,
              env: msg.env,
              detached: msg.detached,
              stdio: "ignore",
            });
            if (typeof child.pid === "number") {
              require("node:fs").writeFileSync(${JSON.stringify(latePidFile)}, String(child.pid));
              try { process.send({ type: "spawned", id: msg.id, pid: child.pid }); } catch {}
            }
          }, ${responseTimeoutMs + 1_000});
        }
      });
    `;

    // Use a real helper for the second spawn after retirement by first testing SIGSTOP on a real helper,
    // AND testing late-PID killing with the slow helper.
    // Part 1: Late-PID reaping on slow helper.
    const slowLauncher = createProcessLauncher({
      mode: "proxy",
      responseTimeoutMs,
      helperCommand: {
        executable: process.execPath,
        args: ["-e", slowHelperScript],
      },
    });
    launchers.push(slowLauncher);
    await slowLauncher.start();

    const stalledChild = slowLauncher.spawn("sleep", ["60"], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
    });
    const stalledError = await new Promise<NodeJS.ErrnoException>((resolve) => {
      let captured: NodeJS.ErrnoException | null = null;
      stalledChild.on("error", (err: NodeJS.ErrnoException) => {
        captured = err;
      });
      stalledChild.on("close", () => resolve(captured!));
    });
    expect(stalledError.code).toBe("ETIMEDOUT");

    // Wait for the slow helper to write the late PID, then confirm daemon SIGKILLed it!
    await waitUntil(() => fs.existsSync(latePidFile), 10_000, "slow helper to write late PID");
    const latePid = Number(fs.readFileSync(latePidFile, "utf8").trim());
    expect(latePid).toBeGreaterThan(0);
    await waitUntil(
      () => isProcessGoneOrZombie(latePid),
      3_000,
      `late-arriving abandoned PID ${latePid} to be SIGKILLed`,
    );

    // Part 2: SIGSTOP a real helper, verify timeout retires it and next spawn rotates to a fresh helper.
    const realLauncher = createProcessLauncher({ mode: "proxy", responseTimeoutMs });
    launchers.push(realLauncher);
    await realLauncher.start();
    const pausedHelperPid = realLauncher.helperPid!;

    process.kill(pausedHelperPid, "SIGSTOP");
    try {
      const timedOutChild = realLauncher.spawn("echo", ["never"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timeoutErr = await new Promise<NodeJS.ErrnoException>((resolve) => {
        let captured: NodeJS.ErrnoException | null = null;
        timedOutChild.on("error", (err: NodeJS.ErrnoException) => {
          captured = err;
        });
        timedOutChild.on("close", () => resolve(captured!));
      });
      expect(timeoutErr.code).toBe("ETIMEDOUT");

      // Next spawn rotates immediately to a brand-new healthy helper.
      const rotated = await realLauncher.execFile("sh", ["-c", "echo rotated:$PPID"]);
      const freshHelperPid = realLauncher.helperPid!;
      expect(freshHelperPid).toBeGreaterThan(0);
      expect(freshHelperPid).not.toBe(pausedHelperPid);
      expect(rotated.stdout.trim()).toBe(`rotated:${freshHelperPid}`);
    } finally {
      try {
        process.kill(pausedHelperPid, "SIGCONT");
      } catch {
        // Ignore if already exited.
      }
      try {
        process.kill(pausedHelperPid, "SIGKILL");
      } catch {
        // Ignore if already exited.
      }
    }
  });

  test("opens circuit breaker after consecutive helper start failures and falls back to direct spawn", async () => {
    const launcher = createProcessLauncher({
      mode: "proxy",
      maxConsecutiveStartFailures: 2,
      helperCommand: {
        executable: "/nonexistent/process-launcher-helper",
        args: [],
      },
    });
    launchers.push(launcher);

    // 2 consecutive start failures trip the circuit breaker.
    await expect(launcher.start()).rejects.toThrow();
    await expect(launcher.start()).rejects.toThrow();

    // Circuit breaker is now open: spawns transparently fall back to direct node:child_process.
    const result = await launcher.execFile("sh", ["-c", "echo fallback:$PPID"]);
    expect(result.stdout.trim()).toBe(`fallback:${process.pid}`);
  });

  test("degrades immediately to direct spawn on the first command when auto-mode start() fails", async () => {
    const launcher = createProcessLauncher({
      mode: "auto",
      platform: "linux",
      uvVersion: "1.51.0",
      maxConsecutiveStartFailures: 3,
      helperCommand: {
        executable: "/nonexistent/process-launcher-helper",
        args: [],
      },
    });
    launchers.push(launcher);

    // In auto mode, start() degrades cleanly without throwing.
    await expect(launcher.start()).resolves.toBeUndefined();
    expect(launcher.helperPid).toBeNull();

    // The very first command must succeed immediately via direct fallback (not fail 3 times first).
    const first = await launcher.execFile("sh", ["-c", "echo auto-fallback:$PPID"]);
    expect(first.stdout.trim()).toBe(`auto-fallback:${process.pid}`);
  });

  test("graceful close() terminates the helper and deletes its private 0700 socket directory", async () => {
    const socketBaseDir = makeTempDir("pl-close-");
    const launcher = createProcessLauncher({ mode: "proxy", socketBaseDir });
    launchers.push(launcher);
    await launcher.start();

    const helperPid = launcher.helperPid!;
    const createdDirs = fs.readdirSync(socketBaseDir).filter((name) => name.startsWith("pl-"));
    expect(createdDirs.length).toBe(1);
    const socketDir = path.join(socketBaseDir, createdDirs[0]!);
    expect(fs.statSync(socketDir).mode & 0o777).toBe(0o700);

    await launcher.close();
    expect(launcher.helperPid).toBeNull();
    expect(fs.existsSync(socketDir)).toBe(false);
    await waitUntil(
      () => isProcessGoneOrZombie(helperPid),
      3_000,
      `helper ${helperPid} to exit on close()`,
    );

    // Idempotent second close().
    await launcher.close();
  });
});
