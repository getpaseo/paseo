import { spawn as nodeSpawn, type ChildProcess, type StdioOptions } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  encodeSocketHeader,
  type DaemonToHelperMessage,
  type HelperToDaemonMessage,
  type SerializedSpawnError,
  type SpawnRequestPayload,
  type StdioFd,
} from "./protocol.js";

interface RunningChild {
  readonly pid: number;
  readonly detached: boolean;
}

interface BlockingSocketHandle {
  setBlocking?(blocking: boolean): void;
}

function killTarget(pid: number, detached: boolean, signal: NodeJS.Signals): void {
  if (detached) {
    try {
      process.kill(-pid, signal);
    } catch {
      // Ignore ESRCH when the process group already exited.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Ignore ESRCH when the process already exited.
  }
}

function serializeSpawnError(error: unknown): SerializedSpawnError {
  if (error instanceof Error) {
    const errnoError = error as NodeJS.ErrnoException & { spawnargs?: string[] };
    return {
      message: errnoError.message,
      ...(errnoError.code !== undefined ? { code: errnoError.code } : {}),
      ...(errnoError.errno !== undefined ? { errno: errnoError.errno } : {}),
      ...(errnoError.syscall !== undefined ? { syscall: errnoError.syscall } : {}),
      ...(errnoError.path !== undefined ? { path: errnoError.path } : {}),
      ...(Array.isArray(errnoError.spawnargs) ? { spawnargs: [...errnoError.spawnargs] } : {}),
    };
  }
  return { message: String(error) };
}

function connectStdioSocket(
  socketPath: string,
  token: Buffer,
  id: number,
  fd: StdioFd,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.pause();

    let settled = false;
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      reject(error);
    };

    socket.once("error", fail);
    socket.once("connect", () => {
      const header = encodeSocketHeader(token, id, fd);
      socket.write(header, (writeError) => {
        if (writeError) {
          fail(writeError);
          return;
        }
        if (settled) {
          socket.destroy();
          return;
        }
        settled = true;
        socket.off("error", fail);
        // Prevent uncaught errors when the helper destroys its handle after spawn.
        socket.on("error", () => {});
        const internalHandle = (socket as { _handle?: BlockingSocketHandle })._handle;
        try {
          internalHandle?.setBlocking?.(true);
        } catch {
          // Best-effort: continue even if the runtime does not expose setBlocking.
        }
        resolve(socket);
      });
    });
  });
}

function destroySockets(sockets: readonly net.Socket[]): void {
  for (const socket of sockets) {
    socket.destroy();
  }
}

interface ConnectStdioResult {
  readonly stdio: Array<"ignore" | net.Socket>;
  readonly openedSockets: net.Socket[];
  readonly error: NodeJS.ErrnoException | null;
}

async function connectRequestedStdio(
  socketPath: string,
  token: Buffer,
  request: SpawnRequestPayload,
): Promise<ConnectStdioResult> {
  const openedSockets: net.Socket[] = [];
  const stdio: Array<"ignore" | net.Socket> = ["ignore", "ignore", "ignore"];
  const fdsToConnect: StdioFd[] = [];
  for (const fd of [0, 1, 2] as const) {
    if (request.stdio[fd] === "pipe") {
      fdsToConnect.push(fd);
    }
  }

  const settledConnections = await Promise.allSettled(
    fdsToConnect.map(async (fd) => ({
      fd,
      socket: await connectStdioSocket(socketPath, token, request.id, fd),
    })),
  );

  let firstConnectError: NodeJS.ErrnoException | null = null;
  for (const result of settledConnections) {
    if (result.status === "fulfilled") {
      openedSockets.push(result.value.socket);
      stdio[result.value.fd] = result.value.socket;
    } else if (firstConnectError === null) {
      firstConnectError =
        result.reason instanceof Error
          ? (result.reason as NodeJS.ErrnoException)
          : new Error(String(result.reason));
    }
  }

  return { stdio, openedSockets, error: firstConnectError };
}

function wireSpawnedChild(params: {
  readonly child: ChildProcess;
  readonly request: SpawnRequestPayload;
  readonly running: Map<number, RunningChild>;
  readonly isOrphaned: () => boolean;
  readonly safeSend: (message: HelperToDaemonMessage) => void;
  readonly onSettled: () => void;
}): void {
  const { child, request, running, isOrphaned, safeSend, onSettled } = params;
  let settled = false;
  let notifiedSpawn = false;

  const notifySpawned = (pid: number): void => {
    if (notifiedSpawn) {
      return;
    }
    notifiedSpawn = true;
    if (isOrphaned()) {
      killTarget(pid, request.detached, "SIGKILL");
      return;
    }
    running.set(request.id, { pid, detached: request.detached });
    safeSend({ type: "spawned", id: request.id, pid });
  };

  if (typeof child.pid === "number") {
    notifySpawned(child.pid);
  } else {
    child.once("spawn", () => {
      if (typeof child.pid === "number") {
        notifySpawned(child.pid);
      }
    });
  }

  child.once("error", (error) => {
    if (settled) {
      return;
    }
    settled = true;
    running.delete(request.id);
    safeSend({
      type: "error",
      id: request.id,
      error: serializeSpawnError(error),
    });
    onSettled();
  });

  child.once("exit", (code, signal) => {
    if (settled) {
      return;
    }
    settled = true;
    running.delete(request.id);
    safeSend({
      type: "exit",
      id: request.id,
      code,
      signal,
    });
    onSettled();
  });
}

function cleanupHelperSocketDir(socketPath: string | null): void {
  if (!socketPath) {
    return;
  }
  try {
    // Runs inside the standalone helper process right before process.exit(0) on orphan death.
    // oxlint-disable-next-line paseo/no-sync-io
    fs.rmSync(path.dirname(socketPath), { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Entrypoint for packaged or SEA binaries hosting the process launcher helper
 * under a hidden subcommand (paired with `CreateProcessLauncherOptions.helperCommand`).
 */
export function runProcessLauncherWorker(): void {
  const initialPpid = process.ppid;
  const running = new Map<number, RunningChild>();
  let socketPath: string | null = null;
  let token: Buffer | null = null;
  let gracefulClosing = false;
  let orphaned = false;
  let pendingSpawns = 0;

  const safeSend = (message: HelperToDaemonMessage): void => {
    if (!process.connected || typeof process.send !== "function") {
      return;
    }
    try {
      process.send(message);
    } catch {
      // IPC channel may already be closing during shutdown.
    }
  };

  const exitOrphaned = (): void => {
    orphaned = true;
    for (const entry of running.values()) {
      killTarget(entry.pid, entry.detached, "SIGKILL");
    }
    running.clear();
    cleanupHelperSocketDir(socketPath);
    process.exit(0);
  };

  const maybeExitAfterGracefulClose = (): void => {
    if (gracefulClosing && running.size === 0 && pendingSpawns === 0) {
      process.exit(0);
    }
  };

  const ppidCheckInterval = setInterval(() => {
    if (!gracefulClosing && process.ppid !== initialPpid) {
      exitOrphaned();
    }
  }, 1_000);
  ppidCheckInterval.unref();

  process.on("disconnect", () => {
    if (!gracefulClosing) {
      exitOrphaned();
    }
    maybeExitAfterGracefulClose();
  });

  const handleSpawn = async (request: SpawnRequestPayload): Promise<void> => {
    if (gracefulClosing || orphaned || !socketPath || !token) {
      safeSend({
        type: "error",
        id: request.id,
        error: { message: "Process launcher helper is not ready", code: "EPIPE" },
      });
      return;
    }

    pendingSpawns += 1;
    let openedSockets: net.Socket[] = [];
    try {
      const connected = await connectRequestedStdio(socketPath, token, request);
      openedSockets = connected.openedSockets;

      if (connected.error !== null) {
        destroySockets(openedSockets);
        pendingSpawns -= 1;
        safeSend({
          type: "socket_error",
          id: request.id,
          ...(connected.error.code !== undefined ? { code: connected.error.code } : {}),
          message: connected.error.message,
        });
        maybeExitAfterGracefulClose();
        return;
      }

      if (orphaned || gracefulClosing) {
        destroySockets(openedSockets);
        pendingSpawns -= 1;
        maybeExitAfterGracefulClose();
        return;
      }

      const child = nodeSpawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: request.env,
        stdio: connected.stdio as StdioOptions,
        detached: request.detached,
        shell: request.shell,
        ...(request.argv0 !== undefined ? { argv0: request.argv0 } : {}),
        ...(request.uid !== undefined ? { uid: request.uid } : {}),
        ...(request.gid !== undefined ? { gid: request.gid } : {}),
      });
      destroySockets(openedSockets);
      openedSockets = [];
      pendingSpawns -= 1;

      wireSpawnedChild({
        child,
        request,
        running,
        isOrphaned: () => orphaned,
        safeSend,
        onSettled: maybeExitAfterGracefulClose,
      });
    } catch (spawnError) {
      destroySockets(openedSockets);
      pendingSpawns = Math.max(0, pendingSpawns - 1);
      safeSend({
        type: "error",
        id: request.id,
        error: serializeSpawnError(spawnError),
      });
      maybeExitAfterGracefulClose();
    }
  };

  process.on("message", (raw: unknown) => {
    const message = raw as DaemonToHelperMessage | null;
    if (!message || typeof message !== "object") {
      return;
    }

    if (message.type === "init") {
      socketPath = message.socketPath;
      token = Buffer.from(message.tokenHex, "hex");
      safeSend({ type: "ready", pid: process.pid });
      return;
    }

    if (message.type === "close") {
      gracefulClosing = true;
      maybeExitAfterGracefulClose();
      return;
    }

    if (message.type === "spawn") {
      void handleSpawn(message);
    }
  });
}

/**
 * Self-contained, zero-dependency helper script launched via `node -e` by default.
 * Mirrors `runProcessLauncherWorker()` using only Node builtins so it works in
 * `tsx`, `vitest`, compiled dist, npm CLI, and Electron `app.asar`.
 */
export const WORKER_SOURCE = `"use strict";
const cp = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const initialPpid = process.ppid;
const running = new Map();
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

function exitOrphaned() {
  orphaned = true;
  for (const entry of running.values()) {
    killTarget(entry.pid, entry.detached, "SIGKILL");
  }
  running.clear();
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

function connectStdioSocket(path, tok, id, fd) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(path);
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
  }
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
    safeSend({ type: "error", id: req.id, error: { message: "Process launcher helper is not ready", code: "EPIPE" } });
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
      fds.map(async (fd) => ({ fd, socket: await connectStdioSocket(activeSocketPath, activeToken, req.id, fd) })),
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
