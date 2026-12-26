import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { createProcessLauncher, type ProcessLauncher } from "./index.js";
import { isProcessGoneOrZombie, waitUntil } from "./internal/test-helpers.js";

const isLinux = process.platform === "linux";

async function stallEventLoopInCheckPhase(
  minDurationMs: number,
  readyFilePath: string,
  maxDurationMs = minDurationMs + 5_000,
): Promise<void> {
  // Run the synchronous stall in libuv's check phase (setImmediate) so the next
  // tick starts with uv__update_time -> uv__run_timers BEFORE uv__io_poll, matching
  // real daemon stalls during I/O or check callbacks.
  await new Promise<void>((resolve) => {
    setImmediate(() => {
      const startedAt = Date.now();
      const minEnd = startedAt + minDurationMs;
      const maxEnd = startedAt + maxDurationMs;
      while (Date.now() < minEnd || (!fs.existsSync(readyFilePath) && Date.now() < maxEnd)) {
        // Intentional synchronous stall to test libuv timer-vs-poll ordering.
      }
      resolve();
    });
  });
}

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

  test("survives daemon event-loop stall exceeding headerReadTimeoutMs after socket accept without dropping socket or rotating helper", async () => {
    const markerDir = makeTempDir("pl-header-stall-");
    const connectedFile = path.join(markerDir, "connected");
    const headerWrittenFile = path.join(markerDir, "header-written");

    // Custom helper: connects stdout/stderr Unix sockets first, signals "connected",
    // then delays 150ms before writing the 24-byte headers and spawning the child.
    // The daemon accepts the sockets, stalls synchronously past HEADER_READ_TIMEOUT_MS (5000ms)
    // while the helper writes the 24-byte headers into the kernel buffer, and then wakes up.
    const helperScript = `
      const cp = require("node:child_process");
      const fs = require("node:fs");
      const net = require("node:net");
      let socketPath = null;
      let token = null;

      function writeHeader(socket, id, fd) {
        return new Promise((resolve, reject) => {
          const header = Buffer.allocUnsafe(24);
          token.copy(header, 0, 0, 16);
          header.writeUInt32BE(id, 16);
          header.writeUInt32BE(fd, 20);
          socket.write(header, (err) => (err ? reject(err) : resolve()));
        });
      }

      process.on("message", async (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "init") {
          socketPath = msg.socketPath;
          token = Buffer.from(msg.tokenHex, "hex");
          process.send({ type: "ready", pid: process.pid });
          return;
        }
        if (msg.type === "close") {
          process.exit(0);
        }
        if (msg.type === "spawn") {
          const fds = [0, 1, 2].filter((fd) => msg.stdio[fd] === "pipe");
          const sockets = await Promise.all(
            fds.map(
              (fd) =>
                new Promise((resolve, reject) => {
                  const s = net.createConnection(socketPath);
                  s.pause();
                  s.once("error", reject);
                  s.once("connect", () => resolve({ fd, socket: s }));
                }),
            ),
          );
          fs.writeFileSync(${JSON.stringify(connectedFile)}, "1");
          await new Promise((r) => setTimeout(r, 150));

          const stdio = ["ignore", "ignore", "ignore"];
          try {
            for (const item of sockets) {
              await writeHeader(item.socket, msg.id, item.fd);
              item.socket.on("error", () => {});
              if (item.socket._handle && typeof item.socket._handle.setBlocking === "function") {
                item.socket._handle.setBlocking(true);
              }
              stdio[item.fd] = item.socket;
            }
          } catch (err) {
            for (const item of sockets) item.socket.destroy();
            process.send({
              type: "socket_error",
              id: msg.id,
              code: err && err.code,
              message: err && err.message ? err.message : String(err),
            });
            return;
          }

          const child = cp.spawn(msg.command, msg.args, {
            cwd: msg.cwd,
            env: msg.env,
            stdio,
            detached: msg.detached,
            shell: msg.shell,
          });
          for (const item of sockets) item.socket.destroy();
          fs.writeFileSync(${JSON.stringify(headerWrittenFile)}, "1");
          process.send({ type: "spawned", id: msg.id, pid: child.pid });
          child.once("exit", (code, signal) => {
            process.send({ type: "exit", id: msg.id, code, signal });
          });
        }
      });
    `;

    const warnings: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const launcher = createProcessLauncher({
      mode: "proxy",
      helperCommand: { executable: process.execPath, args: ["-e", helperScript] },
      logger: {
        warn(fields, message) {
          warnings.push({ fields, message });
        },
      },
    });
    launchers.push(launcher);
    await launcher.start();

    const helperPidBefore = launcher.helperPid!;
    const execPromise = launcher.execFile("sh", ["-c", "echo post-accept-stall-ok"]);

    await waitUntil(() => fs.existsSync(connectedFile), 5_000, "helper to connect stdio sockets");
    // Give net.Server one turn to accept the connected sockets and arm headerTimer before stalling.
    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    await stallEventLoopInCheckPhase(5_250, headerWrittenFile);

    const result = await Promise.race([
      execPromise,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("execFile wedged after post-accept headerTimer stall")),
          2_500,
        ),
      ),
    ]);

    expect(result.stdout.trim()).toBe("post-accept-stall-ok");
    expect(result.stderr).toBe("");
    expect(launcher.helperPid).toBe(helperPidBefore);
    expect(warnings).toEqual([]);
  });

  test("survives daemon event-loop stall exceeding responseTimeoutMs during helper startup (readyTimer)", async () => {
    const markerDir = makeTempDir("pl-ready-stall-");
    const initReceivedFile = path.join(markerDir, "init-received");
    const readySentFile = path.join(markerDir, "ready-sent");
    const responseTimeoutMs = 1_500;

    const helperScript = `
      const fs = require("node:fs");
      process.on("message", (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "init") {
          fs.writeFileSync(${JSON.stringify(initReceivedFile)}, "1");
          setTimeout(() => {
            process.send({ type: "ready", pid: process.pid });
            fs.writeFileSync(${JSON.stringify(readySentFile)}, "1");
          }, 80);
          return;
        }
        if (msg.type === "close") {
          process.exit(0);
        }
      });
    `;

    const warnings: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const launcher = createProcessLauncher({
      mode: "proxy",
      responseTimeoutMs,
      maxConsecutiveStartFailures: 1,
      helperCommand: { executable: process.execPath, args: ["-e", helperScript] },
      logger: {
        warn(fields, message) {
          warnings.push({ fields, message });
        },
      },
    });
    launchers.push(launcher);

    const startPromise = launcher.start();
    await waitUntil(() => fs.existsSync(initReceivedFile), 5_000, "helper to receive init");

    await stallEventLoopInCheckPhase(responseTimeoutMs + 250, readySentFile);

    await expect(startPromise).resolves.toBeUndefined();
    expect(launcher.helperPid).not.toBeNull();
    expect(warnings).toEqual([]);
  });

  test("survives daemon event-loop stall exceeding attachTimeoutMs before socket accept (two-hop setImmediate)", async () => {
    const markerDir = makeTempDir("pl-pre-accept-stall-");
    const spawnedSentFile = path.join(markerDir, "spawned-sent");
    const socketsConnectedFile = path.join(markerDir, "sockets-connected");
    const responseTimeoutMs = 1_500;

    // Custom helper: sends IPC "spawned" BEFORE connecting stdio sockets so the daemon
    // enters Phase B (attachTimer). After a brief delay (while the daemon is stalled in
    // check phase), the helper connects stdout/stderr, writes 24-byte headers, spawns the
    // child, and sends "exit". On wakeup, tick 1 accepts the sockets and tick 2 reads
    // their 24-byte headers before two-hop setImmediate can expire.
    const helperScript = `
      const cp = require("node:child_process");
      const fs = require("node:fs");
      const net = require("node:net");
      let socketPath = null;
      let token = null;

      function connectAndWriteHeader(id, fd) {
        return new Promise((resolve, reject) => {
          const socket = net.createConnection(socketPath);
          socket.pause();
          socket.once("error", reject);
          socket.once("connect", () => {
            const header = Buffer.allocUnsafe(24);
            token.copy(header, 0, 0, 16);
            header.writeUInt32BE(id, 16);
            header.writeUInt32BE(fd, 20);
            socket.write(header, (err) => {
              if (err) {
                socket.destroy();
                reject(err);
                return;
              }
              socket.on("error", () => {});
              if (socket._handle && typeof socket._handle.setBlocking === "function") {
                socket._handle.setBlocking(true);
              }
              resolve(socket);
            });
          });
        });
      }

      process.on("message", async (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "init") {
          socketPath = msg.socketPath;
          token = Buffer.from(msg.tokenHex, "hex");
          process.send({ type: "ready", pid: process.pid });
          return;
        }
        if (msg.type === "close") {
          process.exit(0);
        }
        if (msg.type === "spawn") {
          // Send "spawned" first so daemon arms attachTimer while sockets are not yet connected.
          process.send({ type: "spawned", id: msg.id, pid: process.pid });
          fs.writeFileSync(${JSON.stringify(spawnedSentFile)}, "1");
          await new Promise((r) => setTimeout(r, 150));

          const fds = [0, 1, 2].filter((fd) => msg.stdio[fd] === "pipe");
          const stdio = ["ignore", "ignore", "ignore"];
          const opened = [];
          for (const fd of fds) {
            const s = await connectAndWriteHeader(msg.id, fd);
            opened.push(s);
            stdio[fd] = s;
          }
          const child = cp.spawn(msg.command, msg.args, {
            cwd: msg.cwd,
            env: msg.env,
            stdio,
            detached: msg.detached,
            shell: msg.shell,
          });
          for (const s of opened) s.destroy();
          fs.writeFileSync(${JSON.stringify(socketsConnectedFile)}, "1");
          child.once("exit", (code, signal) => {
            process.send({ type: "exit", id: msg.id, code, signal });
          });
        }
      });
    `;

    const warnings: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const launcher = createProcessLauncher({
      mode: "proxy",
      responseTimeoutMs,
      helperCommand: { executable: process.execPath, args: ["-e", helperScript] },
      logger: {
        warn(fields, message) {
          warnings.push({ fields, message });
        },
      },
    });
    launchers.push(launcher);
    await launcher.start();

    const helperPidBefore = launcher.helperPid!;
    const execPromise = launcher.execFile("sh", ["-c", "echo pre-accept-stall-ok"]);

    await waitUntil(() => fs.existsSync(spawnedSentFile), 5_000, "helper to send spawned IPC");
    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    await stallEventLoopInCheckPhase(responseTimeoutMs + 250, socketsConnectedFile);

    const result = await execPromise;
    expect(result.stdout.trim()).toBe("pre-accept-stall-ok");
    expect(result.stderr).toBe("");
    expect(launcher.helperPid).toBe(helperPidBefore);
    expect(warnings).toEqual([]);
  });

  test("settles missing, truncated, and invalid-header stdio sockets after spawned+exit without killing an already-exited PID", async () => {
    const responseTimeoutMs = 1_200;
    // Live decoy process whose PID is reported as an already-exited child to prove
    // neither attach-timeout nor helper-crash kills an already-exited (reused) PID.
    const decoy = nodeSpawn("sleep", ["60"], { stdio: "ignore" });
    const decoyPid = decoy.pid!;
    expect(decoyPid).toBeGreaterThan(0);

    try {
      // Custom helper controlled by the first arg ("missing" | "truncated" | "invalid-token"):
      // connects fd=1 validly, handles fd=2 according to the mode, reports spawned + exit
      // with decoyPid so knownExit becomes true while fd=2 never attaches.
      const faultyHelperScript = `
        const net = require("node:net");
        let socketPath = null;
        let token = null;

        function connectWithHeader(headerBuf, closeImmediately) {
          return new Promise((resolve) => {
            const s = net.createConnection(socketPath);
            s.on("error", () => {});
            s.once("connect", () => {
              s.write(headerBuf, () => {
                if (closeImmediately) {
                  s.end();
                } else {
                  setTimeout(() => s.destroy(), 50);
                }
                resolve();
              });
            });
          });
        }

        function validHeader(id, fd) {
          const buf = Buffer.allocUnsafe(24);
          token.copy(buf, 0, 0, 16);
          buf.writeUInt32BE(id, 16);
          buf.writeUInt32BE(fd, 20);
          return buf;
        }

        process.on("message", async (msg) => {
          if (!msg || typeof msg !== "object") return;
          if (msg.type === "init") {
            socketPath = msg.socketPath;
            token = Buffer.from(msg.tokenHex, "hex");
            process.send({ type: "ready", pid: process.pid });
            return;
          }
          if (msg.type === "close") {
            process.exit(0);
          }
          if (msg.type === "spawn") {
            const mode = msg.args[0] || "missing";
            // Always connect fd=1 cleanly so staged sibling socket cleanup is exercised.
            await connectWithHeader(validHeader(msg.id, 1), true);
            if (mode === "truncated") {
              await connectWithHeader(Buffer.alloc(10, 0x41), true);
            } else if (mode === "invalid-token") {
              const bad = validHeader(msg.id, 2);
              bad[0] ^= 0xff;
              await connectWithHeader(bad, true);
            }
            process.send({ type: "spawned", id: msg.id, pid: ${decoyPid} });
            process.send({ type: "exit", id: msg.id, code: 0, signal: null });
          }
        });
      `;

      const warnings: Array<{ fields: Record<string, unknown>; message: string }> = [];
      const launcher = createProcessLauncher({
        mode: "proxy",
        responseTimeoutMs,
        helperCommand: { executable: process.execPath, args: ["-e", faultyHelperScript] },
        logger: {
          warn(fields, message) {
            warnings.push({ fields, message });
          },
        },
      });
      launchers.push(launcher);
      await launcher.start();

      // 1) Missing, truncated, and invalid-header variants via spawn():
      //    must settle with error -> close (never spawn or exit), within bounded attachTimeoutMs.
      for (const variant of ["missing", "truncated", "invalid-token"] as const) {
        const child = launcher.spawn("fake-cmd", [variant], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        const events: string[] = [];
        let capturedError: NodeJS.ErrnoException | null = null;
        const settled = new Promise<void>((resolve, reject) => {
          const guard = setTimeout(
            () => reject(new Error(`spawn(${variant}) hung past attachTimeoutMs`)),
            responseTimeoutMs + 2_500,
          );
          child.on("spawn", () => events.push("spawn"));
          child.on("exit", () => events.push("exit"));
          child.on("error", (err: NodeJS.ErrnoException) => {
            events.push("error");
            capturedError = err;
          });
          child.on("close", () => {
            events.push("close");
            clearTimeout(guard);
            resolve();
          });
        });
        await settled;
        expect(events).toEqual(["error", "close"]);
        expect(capturedError?.code).toBe("ETIMEDOUT");
      }

      // 2) execFile with long 30s timeout and short 50ms timeout both reject promptly.
      const longTimeoutPromise = launcher.execFile("fake-cmd", ["missing"], {
        timeout: 30_000,
        killSignal: "SIGKILL",
      });
      const shortTimeoutPromise = launcher.execFile("fake-cmd", ["truncated"], {
        timeout: 50,
        killSignal: "SIGKILL",
      });

      const [longErr, shortErr] = await Promise.race([
        Promise.all([
          longTimeoutPromise.then(
            () => null,
            (err: NodeJS.ErrnoException) => err,
          ),
          shortTimeoutPromise.then(
            () => null,
            (err: NodeJS.ErrnoException) => err,
          ),
        ]),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("execFile hung past attachTimeoutMs")),
            responseTimeoutMs + 2_500,
          ),
        ),
      ]);
      expect(longErr?.code).toBe("ETIMEDOUT");
      expect(shortErr?.code).toBe("ETIMEDOUT");

      // 3) runGitCommand-style waiter ("exit" | "close" | "error") settles cleanly.
      const gitStyleChild = launcher.spawn("fake-cmd", ["missing"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const gitStyleSettled = await Promise.race([
        new Promise<string>((resolve) => {
          gitStyleChild.once("exit", () => resolve("exit"));
          gitStyleChild.once("close", () => resolve("close"));
          gitStyleChild.once("error", () => resolve("error"));
        }),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("git-style waiter hung past attachTimeoutMs")),
            responseTimeoutMs + 2_500,
          ),
        ),
      ]);
      expect(gitStyleSettled).toBe("error");

      // 4) Helper crash while entry is stuck in "spawning" with knownExit === true must settle
      //    and must STILL NOT kill the already-exited (decoy) PID.
      const crashChild = launcher.spawn("fake-cmd", ["missing"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      await waitUntil(() => crashChild.pid === decoyPid, 3_000, "crashChild to receive spawned");
      // Give the immediately-following IPC "exit" message a turn to arrive before killing helper.
      await new Promise<void>((resolve) => setTimeout(resolve, 40));

      const crashEvents: string[] = [];
      const crashSettled = new Promise<void>((resolve, reject) => {
        const guard = setTimeout(
          () => reject(new Error("crashChild hung after helper SIGKILL")),
          3_000,
        );
        crashChild.on("error", () => crashEvents.push("error"));
        crashChild.on("close", () => {
          crashEvents.push("close");
          clearTimeout(guard);
          resolve();
        });
      });
      process.kill(launcher.helperPid!, "SIGKILL");
      await crashSettled;
      expect(crashEvents).toEqual(["error", "close"]);

      // Decoy PID must remain alive throughout all attach-timeout and helper-crash failures.
      expect(isProcessGoneOrZombie(decoyPid)).toBe(false);
      expect(
        warnings.some(
          (w) =>
            w.message.includes("timed out attaching child stdio sockets") &&
            Array.isArray(w.fields.missingFds) &&
            (w.fields.missingFds as number[]).includes(2),
        ),
      ).toBe(true);
      expect(warnings.some((w) => w.message.includes("rejected invalid header"))).toBe(true);
    } finally {
      try {
        process.kill(decoyPid, "SIGKILL");
      } catch {
        // Ignore if already exited.
      }
      await new Promise<void>((resolve) => decoy.once("close", () => resolve()));
    }
  });

  test("kills live child PID and settles cleanly when stdio socket never attaches", async () => {
    const responseTimeoutMs = 1_200;
    const childPidFile = path.join(makeTempDir("pl-live-missing-"), "child.pid");

    const helperScript = `
      const cp = require("node:child_process");
      const fs = require("node:fs");
      const net = require("node:net");
      let socketPath = null;
      let token = null;

      process.on("message", (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "init") {
          socketPath = msg.socketPath;
          token = Buffer.from(msg.tokenHex, "hex");
          process.send({ type: "ready", pid: process.pid });
          return;
        }
        if (msg.type === "close") {
          process.exit(0);
        }
        if (msg.type === "spawn") {
          // Connect only fd=1; intentionally drop fd=2 while spawning a live sleep child.
          const s = net.createConnection(socketPath);
          s.on("error", () => {});
          s.once("connect", () => {
            const header = Buffer.allocUnsafe(24);
            token.copy(header, 0, 0, 16);
            header.writeUInt32BE(msg.id, 16);
            header.writeUInt32BE(1, 20);
            s.write(header, () => {
              const child = cp.spawn(msg.command, msg.args, {
                cwd: msg.cwd,
                env: msg.env,
                stdio: ["ignore", s, "ignore"],
                detached: msg.detached,
              });
              s.destroy();
              fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
              process.send({ type: "spawned", id: msg.id, pid: child.pid });
              child.once("exit", (code, signal) => {
                process.send({ type: "exit", id: msg.id, code, signal });
              });
            });
          });
        }
      });
    `;

    const warnings: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const launcher = createProcessLauncher({
      mode: "proxy",
      responseTimeoutMs,
      helperCommand: { executable: process.execPath, args: ["-e", helperScript] },
      logger: {
        warn(fields, message) {
          warnings.push({ fields, message });
        },
      },
    });
    launchers.push(launcher);
    await launcher.start();

    let livePid = 0;
    try {
      const child = launcher.spawn("sleep", ["60"], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const events: string[] = [];
      let capturedError: NodeJS.ErrnoException | null = null;
      await new Promise<void>((resolve, reject) => {
        const guard = setTimeout(
          () => reject(new Error("live child with missing socket hung past attachTimeoutMs")),
          responseTimeoutMs + 2_500,
        );
        child.on("spawn", () => events.push("spawn"));
        child.on("exit", () => events.push("exit"));
        child.on("error", (err: NodeJS.ErrnoException) => {
          events.push("error");
          capturedError = err;
        });
        child.on("close", () => {
          events.push("close");
          clearTimeout(guard);
          resolve();
        });
      });

      expect(events).toEqual(["error", "close"]);
      expect(capturedError?.code).toBe("ETIMEDOUT");

      await waitUntil(() => fs.existsSync(childPidFile), 3_000, "live child PID file");
      livePid = Number(fs.readFileSync(childPidFile, "utf8").trim());
      expect(livePid).toBeGreaterThan(0);

      await waitUntil(
        () => isProcessGoneOrZombie(livePid),
        3_000,
        `live child ${livePid} to be SIGKILLed on attach timeout`,
      );
      expect(
        warnings.some(
          (w) =>
            w.fields.command === "sleep" &&
            w.fields.pid === livePid &&
            Array.isArray(w.fields.missingFds) &&
            (w.fields.missingFds as number[]).includes(2),
        ),
      ).toBe(true);
    } finally {
      if (livePid > 0) {
        try {
          process.kill(-livePid, "SIGKILL");
        } catch {
          // Ignore.
        }
        try {
          process.kill(livePid, "SIGKILL");
        } catch {
          // Ignore.
        }
      }
    }
  });

  test("drains and closes a retired helper session once its wedged pre-spawn entry times out", async () => {
    const responseTimeoutMs = 1_200;
    const socketBaseDir = makeTempDir("pl-retired-drain-");

    // First spawn drops fd=2 (enters Phase B on helper #1); second spawn triggers
    // socket_error after we delete helper #1's socket dir, retiring helper #1 and
    // rotating to helper #2. Helper #1 must drain its wedged entry at attachTimeoutMs
    // and exit cleanly instead of leaking forever.
    const helperScript = `
      const cp = require("node:child_process");
      const net = require("node:net");
      let socketPath = null;
      let token = null;

      function connectStdio(id, fd) {
        return new Promise((resolve, reject) => {
          const s = net.createConnection(socketPath);
          s.pause();
          let done = false;
          const fail = (err) => {
            if (done) return;
            done = true;
            s.destroy();
            reject(err);
          };
          s.once("error", fail);
          s.once("connect", () => {
            const header = Buffer.allocUnsafe(24);
            token.copy(header, 0, 0, 16);
            header.writeUInt32BE(id, 16);
            header.writeUInt32BE(fd, 20);
            s.write(header, (err) => {
              if (err) return fail(err);
              done = true;
              s.off("error", fail);
              s.on("error", () => {});
              resolve(s);
            });
          });
        });
      }

      process.on("message", async (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "init") {
          socketPath = msg.socketPath;
          token = Buffer.from(msg.tokenHex, "hex");
          process.send({ type: "ready", pid: process.pid });
          return;
        }
        if (msg.type === "close") {
          process.exit(0);
        }
        if (msg.type === "spawn") {
          if (msg.args[0] === "wedge") {
            const s1 = await connectStdio(msg.id, 1);
            s1.end();
            process.send({ type: "spawned", id: msg.id, pid: process.pid });
            process.send({ type: "exit", id: msg.id, code: 0, signal: null });
            return;
          }
          const fds = [0, 1, 2].filter((fd) => msg.stdio[fd] === "pipe");
          const stdio = ["ignore", "ignore", "ignore"];
          const opened = [];
          try {
            for (const fd of fds) {
              const s = await connectStdio(msg.id, fd);
              opened.push(s);
              stdio[fd] = s;
            }
          } catch (err) {
            for (const s of opened) s.destroy();
            process.send({
              type: "socket_error",
              id: msg.id,
              code: err && err.code,
              message: err && err.message ? err.message : String(err),
            });
            return;
          }
          const child = cp.spawn(msg.command, msg.args, {
            cwd: msg.cwd,
            env: msg.env,
            stdio,
            detached: msg.detached,
          });
          for (const s of opened) s.destroy();
          process.send({ type: "spawned", id: msg.id, pid: child.pid });
          child.once("exit", (code, signal) => {
            process.send({ type: "exit", id: msg.id, code, signal });
          });
        }
      });
    `;

    const launcher = createProcessLauncher({
      mode: "proxy",
      socketBaseDir,
      responseTimeoutMs,
      helperCommand: { executable: process.execPath, args: ["-e", helperScript] },
    });
    launchers.push(launcher);
    await launcher.start();

    const firstHelperPid = launcher.helperPid!;
    const wedgedChild = launcher.spawn("fake-cmd", ["wedge"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const wedgedSettled = new Promise<NodeJS.ErrnoException | null>((resolve, reject) => {
      const guard = setTimeout(
        () => reject(new Error("wedged entry on retired helper hung past attachTimeoutMs")),
        responseTimeoutMs + 3_000,
      );
      let captured: NodeJS.ErrnoException | null = null;
      wedgedChild.on("error", (err: NodeJS.ErrnoException) => {
        captured = err;
      });
      wedgedChild.on("close", () => {
        clearTimeout(guard);
        resolve(captured);
      });
    });

    await waitUntil(() => wedgedChild.pid === firstHelperPid, 3_000, "wedgedChild spawned");

    // Delete helper #1's socket dir and launch a second command to retire helper #1
    // while wedgedChild is still sitting in helper #1's entries map.
    for (const dirName of fs.readdirSync(socketBaseDir).filter((n) => n.startsWith("pl-"))) {
      fs.rmSync(path.join(socketBaseDir, dirName), { recursive: true, force: true });
    }
    const rotated = await launcher.execFile("sh", ["-c", "echo rotated-ok"]);
    expect(rotated.stdout.trim()).toBe("rotated-ok");
    expect(launcher.helperPid).not.toBe(firstHelperPid);

    const wedgedErr = await wedgedSettled;
    expect(wedgedErr?.code).toBe("ETIMEDOUT");

    await waitUntil(
      () => isProcessGoneOrZombie(firstHelperPid),
      4_000,
      `retired helper ${firstHelperPid} to exit after wedged entry drained`,
    );
  });

  test("high-concurrency burst of 50 fast-exiting spawns never falsely triggers attachTimer", async () => {
    const warnings: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const launcher = createProcessLauncher({
      mode: "proxy",
      responseTimeoutMs: 1_500,
      logger: {
        warn(fields, message) {
          warnings.push({ fields, message });
        },
      },
    });
    launchers.push(launcher);
    await launcher.start();

    const helperPidBefore = launcher.helperPid!;
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        launcher.execFile("sh", ["-c", `echo out-${index}; echo err-${index} >&2`]),
      ),
    );

    for (let index = 0; index < results.length; index += 1) {
      expect(results[index]?.stdout.trim()).toBe(`out-${index}`);
      expect(results[index]?.stderr.trim()).toBe(`err-${index}`);
    }
    expect(launcher.helperPid).toBe(helperPidBefore);
    expect(warnings).toEqual([]);
  });
});
