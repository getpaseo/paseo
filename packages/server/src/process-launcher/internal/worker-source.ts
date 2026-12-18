import cp from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import vm from "node:vm";

const WORKER_BUILTINS: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["node:child_process", cp],
  ["node:fs", fs],
  ["node:net", net],
  ["node:path", path],
]);

function requireWorkerBuiltin(specifier: string): unknown {
  const builtin = WORKER_BUILTINS.get(specifier);
  if (builtin === undefined) {
    throw new Error(`Unsupported process-launcher worker builtin: ${specifier}`);
  }
  return builtin;
}

/**
 * Single source of truth for the process-launcher helper worker.
 *
 * Kept as a zero-dependency CommonJS script using only Node builtins so it runs
 * identically via `node -e` (in `tsx`, `vitest`, compiled dist, npm CLI, and
 * Electron `app.asar`) and inside packaged/SEA binaries via `runProcessLauncherWorker()`.
 */
export const WORKER_SOURCE = `"use strict";
const cp = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const initialPpid = process.ppid;
const running = new Map();
const detachedGroups = new Set();
let socketPath = null;
let token = null;
let gracefulClosing = false;
let orphaned = false;
let pendingSpawns = 0;

function safeSend(msg) {
  if (!process.connected || typeof process.send !== "function") return;
  try {
    process.send(msg);
  } catch {}
}

function killTarget(pid, detached, signal) {
  if (detached) {
    try { process.kill(-pid, signal); } catch {}
  }
  try { process.kill(pid, signal); } catch {}
}

function pruneDeadDetachedGroups() {
  for (const pgid of detachedGroups) {
    try {
      process.kill(-pgid, 0);
    } catch (err) {
      if (err && err.code === "ESRCH") {
        detachedGroups.delete(pgid);
      }
    }
  }
}

function exitOrphaned() {
  orphaned = true;
  for (const entry of running.values()) {
    killTarget(entry.pid, entry.detached, "SIGKILL");
  }
  running.clear();
  for (const pgid of detachedGroups) {
    try { process.kill(-pgid, "SIGKILL"); } catch {}
  }
  detachedGroups.clear();
  if (socketPath) {
    try { fs.rmSync(path.dirname(socketPath), { recursive: true, force: true }); } catch {}
  }
  process.exit(0);
}

function maybeExitAfterGracefulClose() {
  if (gracefulClosing && running.size === 0 && pendingSpawns === 0) {
    process.exit(0);
  }
}

function serializeError(err) {
  if (err && typeof err === "object") {
    const out = { message: typeof err.message === "string" ? err.message : String(err) };
    if (err.code !== undefined) out.code = err.code;
    if (err.errno !== undefined) out.errno = err.errno;
    if (err.syscall !== undefined) out.syscall = err.syscall;
    if (err.path !== undefined) out.path = err.path;
    if (Array.isArray(err.spawnargs)) out.spawnargs = err.spawnargs.slice();
    return out;
  }
  return { message: String(err) };
}

function connectStdioSocket(sockPath, tok, id, fd) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    socket.pause();
    let settled = false;
    function fail(err) {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    }
    socket.once("error", fail);
    socket.once("connect", () => {
      const header = Buffer.allocUnsafe(24);
      tok.copy(header, 0, 0, 16);
      header.writeUInt32BE(id, 16);
      header.writeUInt32BE(fd, 20);
      socket.write(header, (writeErr) => {
        if (writeErr) {
          fail(writeErr);
          return;
        }
        if (settled) {
          socket.destroy();
          return;
        }
        settled = true;
        socket.off("error", fail);
        socket.on("error", () => {});
        try {
          if (socket._handle && typeof socket._handle.setBlocking === "function") {
            socket._handle.setBlocking(true);
          }
        } catch {}
        resolve(socket);
      });
    });
  });
}

const ppidTimer = setInterval(() => {
  if (!gracefulClosing && process.ppid !== initialPpid) {
    exitOrphaned();
    return;
  }
  pruneDeadDetachedGroups();
}, 1000);
ppidTimer.unref();

process.on("disconnect", () => {
  if (!gracefulClosing) {
    exitOrphaned();
  }
  maybeExitAfterGracefulClose();
});

async function handleSpawn(req) {
  if (gracefulClosing || orphaned || !socketPath || !token) {
    safeSend({
      type: "error",
      id: req.id,
      error: { message: "Process launcher helper is not ready", code: "EPIPE" },
    });
    return;
  }
  pendingSpawns += 1;
  const activeSocketPath = socketPath;
  const activeToken = token;
  const openedSockets = [];
  const stdio = ["ignore", "ignore", "ignore"];

  try {
    const fds = [];
    for (let fd = 0; fd < 3; fd += 1) {
      if (req.stdio[fd] === "pipe") fds.push(fd);
    }
    const results = await Promise.allSettled(
      fds.map(async (fd) => ({
        fd,
        socket: await connectStdioSocket(activeSocketPath, activeToken, req.id, fd),
      })),
    );
    let firstError = null;
    for (const r of results) {
      if (r.status === "fulfilled") {
        openedSockets.push(r.value.socket);
        stdio[r.value.fd] = r.value.socket;
      } else if (firstError === null) {
        firstError = r.reason;
      }
    }
    if (firstError !== null) {
      for (const s of openedSockets) s.destroy();
      pendingSpawns -= 1;
      safeSend({
        type: "socket_error",
        id: req.id,
        code: firstError && firstError.code,
        message: firstError && firstError.message ? firstError.message : String(firstError),
      });
      maybeExitAfterGracefulClose();
      return;
    }
    if (orphaned || gracefulClosing) {
      for (const s of openedSockets) s.destroy();
      pendingSpawns -= 1;
      maybeExitAfterGracefulClose();
      return;
    }

    const spawnOpts = {
      cwd: req.cwd,
      env: req.env,
      stdio,
      detached: req.detached,
      shell: req.shell,
    };
    if (req.argv0 !== undefined) spawnOpts.argv0 = req.argv0;
    if (req.uid !== undefined) spawnOpts.uid = req.uid;
    if (req.gid !== undefined) spawnOpts.gid = req.gid;

    let child;
    try {
      child = cp.spawn(req.command, req.args, spawnOpts);
    } catch (spawnErr) {
      for (const s of openedSockets) s.destroy();
      pendingSpawns -= 1;
      safeSend({ type: "error", id: req.id, error: serializeError(spawnErr) });
      maybeExitAfterGracefulClose();
      return;
    }

    for (const s of openedSockets) s.destroy();
    pendingSpawns -= 1;

    let settled = false;
    let notifiedSpawn = false;
    function notifySpawned(pid) {
      if (notifiedSpawn) return;
      notifiedSpawn = true;
      if (orphaned) {
        killTarget(pid, req.detached, "SIGKILL");
        return;
      }
      running.set(req.id, { pid, detached: req.detached });
      if (req.detached) {
        detachedGroups.add(pid);
      }
      safeSend({ type: "spawned", id: req.id, pid });
    }

    if (typeof child.pid === "number") {
      notifySpawned(child.pid);
    } else {
      child.once("spawn", () => {
        if (typeof child.pid === "number") notifySpawned(child.pid);
      });
    }

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      running.delete(req.id);
      safeSend({ type: "error", id: req.id, error: serializeError(err) });
      maybeExitAfterGracefulClose();
    });

    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      running.delete(req.id);
      safeSend({ type: "exit", id: req.id, code, signal });
      maybeExitAfterGracefulClose();
    });
  } catch (err) {
    for (const s of openedSockets) s.destroy();
    pendingSpawns = Math.max(0, pendingSpawns - 1);
    safeSend({ type: "error", id: req.id, error: serializeError(err) });
    maybeExitAfterGracefulClose();
  }
}

process.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "init") {
    socketPath = msg.socketPath;
    token = Buffer.from(msg.tokenHex, "hex");
    safeSend({ type: "ready", pid: process.pid });
    return;
  }
  if (msg.type === "close") {
    gracefulClosing = true;
    maybeExitAfterGracefulClose();
    return;
  }
  if (msg.type === "spawn") {
    void handleSpawn(msg);
  }
});
`;

/**
 * Entrypoint for packaged or SEA binaries hosting the process launcher helper
 * under a hidden subcommand (paired with `CreateProcessLauncherOptions.helperCommand`).
 * Executes `WORKER_SOURCE` directly so both launch paths share one implementation.
 */
export function runProcessLauncherWorker(): void {
  const runWorker = vm.runInThisContext(`(function (require) {\n${WORKER_SOURCE}\n})`, {
    filename: "process-launcher-worker.cjs",
  }) as (requireFn: (specifier: string) => unknown) => void;
  runWorker(requireWorkerBuiltin);
}
