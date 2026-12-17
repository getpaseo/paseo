import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { killProcessTarget, type ProxiedChildProcess } from "./proxied-child-process.js";
import {
  decodeSocketHeader,
  deserializeSpawnError,
  isHelperToDaemonMessage,
  SOCKET_HEADER_BYTE_LENGTH,
  TOKEN_BYTE_LENGTH,
  type DaemonToHelperMessage,
  type HelperToDaemonMessage,
  type SpawnRequestPayload,
} from "./protocol.js";
import { WORKER_SOURCE } from "./worker-source.js";

const MAX_SUN_PATH_BYTES = 103;
const HEADER_READ_TIMEOUT_MS = 5_000;
const CLOSE_GRACE_TIMEOUT_MS = 2_000;
const MAX_STALL_EXTENSIONS = 1;

const STRIPPED_HELPER_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "NODE_INSPECT",
  "NODE_INSPECT_RESUME_ON_START",
  "NODE_DEBUG",
  "NODE_DEBUG_NATIVE",
  "NODE_PENDING_DEPRECATION",
  "NODE_EXTRA_CA_CERTS",
  "WATCH_REPORT_DEPENDENCIES",
  "NODE_V8_COVERAGE",
  "V8_COVERAGE",
]);

export interface ProxySessionLogger {
  debug?(fields: Record<string, unknown>, message: string): void;
  warn?(fields: Record<string, unknown>, message: string): void;
}

export interface HelperCommandSpec {
  readonly executable: string;
  readonly args: readonly string[];
}

export interface ProxySessionOptions {
  readonly socketBaseDir?: string;
  readonly helperCommand?: HelperCommandSpec;
  readonly responseTimeoutMs: number;
  readonly logger?: ProxySessionLogger;
  readonly onRetireRequested: (session: ProxySession, reason: string) => void;
  readonly onClosed: (session: ProxySession, failedDuringStart: boolean) => void;
}

export type SpawnDispatchPayload = Omit<SpawnRequestPayload, "id">;

interface SessionEntry {
  readonly id: number;
  readonly payload: SpawnRequestPayload;
  readonly handle: ProxiedChildProcess;
  readonly onSocketError: (code: string | undefined, message: string) => void;
  awaitingSpawned: boolean;
  responseTimer: NodeJS.Timeout | null;
  responseImmediate: NodeJS.Immediate | null;
  stallExtensions: number;
}

interface AbandonedSpawn {
  readonly detached: boolean;
}

type SessionStatus = "starting" | "ready" | "retired" | "closing" | "closed";

function buildHelperEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    if (STRIPPED_HELPER_ENV_KEYS.has(key) || key.startsWith("TSX_") || key.startsWith("VITEST")) {
      continue;
    }
    env[key] = value;
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}

async function createPrivateSocketDirectory(preferredBaseDir?: string): Promise<{
  readonly socketDir: string;
  readonly socketPath: string;
}> {
  const candidates: string[] = [];
  if (preferredBaseDir) {
    candidates.push(preferredBaseDir);
  }
  candidates.push(os.tmpdir());
  if (os.tmpdir() !== "/tmp") {
    candidates.push("/tmp");
  }

  for (const baseDir of candidates) {
    const sampleSocketPath = path.join(baseDir, "pl-XXXXXXXX", "s");
    if (Buffer.byteLength(sampleSocketPath, "utf8") > MAX_SUN_PATH_BYTES) {
      continue;
    }
    try {
      await mkdir(baseDir, { recursive: true });
      const socketDir = await mkdtemp(path.join(baseDir, "pl-"));
      await chmod(socketDir, 0o700);
      const socketPath = path.join(socketDir, "s");
      if (Buffer.byteLength(socketPath, "utf8") <= MAX_SUN_PATH_BYTES) {
        return { socketDir, socketPath };
      }
      await rm(socketDir, { recursive: true, force: true });
    } catch {
      // Try next candidate directory.
    }
  }

  throw new Error("Could not create a private Unix domain socket directory within sun_path limits");
}

function createErrnoError(
  message: string,
  code: string,
  errno: number,
  syscall?: string,
  targetPath?: string,
): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(message);
  error.code = code;
  error.errno = errno;
  if (syscall !== undefined) {
    error.syscall = syscall;
  }
  if (targetPath !== undefined) {
    error.path = targetPath;
  }
  return error;
}

export class ProxySession {
  private status: SessionStatus = "starting";
  private readonly token = randomBytes(TOKEN_BYTE_LENGTH);
  private socketDir: string | null = null;
  private readonly server: net.Server;
  private readonly options: ProxySessionOptions;
  private readonly entries = new Map<number, SessionEntry>();
  private readonly queuedDispatches: SessionEntry[] = [];
  private readonly abandonedIds = new Map<number, AbandonedSpawn>();
  private helper: ChildProcess | null = null;
  private helperPidValue: number | null = null;
  private nextRequestId = 1;
  private ipcMessagesReceived = 0;
  private readyTimer: NodeJS.Timeout | null = null;
  private retiredCleanupTimer: NodeJS.Timeout | null = null;
  private unexpectedDeathHandled = false;
  private closePromise: Promise<void> | null = null;
  readonly ready: Promise<void>;

  constructor(options: ProxySessionOptions) {
    this.options = options;
    this.server = net.createServer((socket) => this.handleIncomingSocket(socket));

    this.ready = this.boot();
    // Prevent unhandled rejections when callers don't directly await `ready` (e.g. lazy spawn).
    this.ready.catch(() => {});
  }

  get helperPid(): number | null {
    return this.status === "ready" ? this.helperPidValue : null;
  }

  get isAcceptingSpawns(): boolean {
    return this.status === "starting" || this.status === "ready";
  }

  get isRetired(): boolean {
    return this.status === "retired";
  }

  dispatch(
    payload: SpawnDispatchPayload,
    handle: ProxiedChildProcess,
    onSocketError: (code: string | undefined, message: string) => void,
  ): () => void {
    const id = this.nextRequestId;
    this.nextRequestId = this.nextRequestId >= 0xffff_ffff ? 1 : this.nextRequestId + 1;

    const entry: SessionEntry = {
      id,
      payload: { ...payload, id },
      handle,
      onSocketError,
      awaitingSpawned: true,
      responseTimer: null,
      responseImmediate: null,
      stallExtensions: 0,
    };

    const settleEntry = (): void => {
      const existing = this.entries.get(id);
      if (!existing) {
        return;
      }
      this.clearEntryTimers(existing);
      this.entries.delete(id);
      this.updateHelperRef();
      this.maybeCloseRetired();
    };

    if (this.status === "starting") {
      this.entries.set(id, entry);
      this.queuedDispatches.push(entry);
      this.updateHelperRef();
      return settleEntry;
    }

    if (this.status === "ready") {
      this.entries.set(id, entry);
      this.updateHelperRef();
      this.sendSpawnEntry(entry);
      return settleEntry;
    }

    const error = createErrnoError(
      "Process launcher session is no longer accepting spawns",
      "EPIPE",
      -os.constants.errno.EPIPE,
      `spawn ${payload.command}`,
      payload.command,
    );
    process.nextTick(() => handle.failBeforeSpawn(error));
    return settleEntry;
  }

  updateHelperRef(): void {
    const helper = this.helper;
    if (!helper || helper.exitCode !== null || helper.signalCode !== null) {
      return;
    }

    const needsRef = this.status === "starting" || this.hasRefedActiveEntry();
    if (needsRef) {
      helper.ref();
      helper.channel?.ref?.();
    } else {
      helper.unref();
      helper.channel?.unref?.();
    }
  }

  markRetired(): void {
    if (this.status === "closing" || this.status === "closed" || this.status === "retired") {
      return;
    }
    this.status = "retired";
    this.scheduleRetiredCleanupIfNeeded();
    this.maybeCloseRetired();
  }

  close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async boot(): Promise<void> {
    try {
      const { socketDir, socketPath } = await createPrivateSocketDirectory(
        this.options.socketBaseDir,
      );
      this.socketDir = socketDir;
      if (this.status === "closing" || this.status === "closed") {
        await this.cleanupSocketDir();
        return;
      }
      await this.listenUnixSocket(socketPath);
      await this.spawnHelperAndWaitReady(socketPath);
    } catch (error) {
      this.handleUnexpectedDeath(error instanceof Error ? error : new Error(String(error)), true);
      throw error;
    }
  }

  private listenUnixSocket(socketPath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.server.off("error", onError);
        this.server.unref();
        this.server.on("error", (serverError) => {
          this.options.logger?.warn?.(
            { err: serverError },
            "Process launcher Unix socket server error",
          );
        });
        resolve();
      };

      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(socketPath);
    });
  }

  private spawnHelperAndWaitReady(socketPath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const command = this.options.helperCommand?.executable ?? process.execPath;
      const args = this.options.helperCommand
        ? [...this.options.helperCommand.args]
        : ["-e", WORKER_SOURCE];

      let helper: ChildProcess;
      try {
        helper = nodeSpawn(command, args, {
          env: buildHelperEnv(),
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
      } catch (spawnError) {
        reject(spawnError);
        return;
      }

      this.helper = helper;
      let settledReady = false;

      const rejectReady = (error: Error): void => {
        if (settledReady) {
          return;
        }
        settledReady = true;
        this.clearReadyTimer();
        reject(error);
      };

      const resolveReady = (pid: number): void => {
        if (settledReady) {
          return;
        }
        settledReady = true;
        this.clearReadyTimer();
        this.helperPidValue = pid;
        if (this.status === "starting") {
          this.status = "ready";
        }
        this.flushQueuedDispatches();
        this.updateHelperRef();
        resolve();
      };

      this.readyTimer = setTimeout(() => {
        this.readyTimer = null;
        rejectReady(
          createErrnoError(
            `Process launcher helper failed to become ready within ${this.options.responseTimeoutMs}ms`,
            "ETIMEDOUT",
            -os.constants.errno.ETIMEDOUT,
          ),
        );
      }, this.options.responseTimeoutMs);
      this.readyTimer.unref();

      helper.on("message", (raw: unknown) => {
        this.ipcMessagesReceived += 1;
        if (!isHelperToDaemonMessage(raw)) {
          return;
        }
        if (raw.type === "ready") {
          resolveReady(raw.pid);
          return;
        }
        this.handleHelperMessage(raw);
      });

      helper.on("error", (error: Error) => {
        if (!settledReady) {
          rejectReady(error);
          return;
        }
        this.handleUnexpectedDeath(error, false);
      });

      helper.once("exit", (code, signal) => {
        const deathError = createErrnoError(
          `Process launcher helper exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          "EPIPE",
          -os.constants.errno.EPIPE,
        );
        if (!settledReady) {
          rejectReady(deathError);
          return;
        }
        this.handleUnexpectedDeath(deathError, false);
      });

      helper.once("disconnect", () => {
        if (this.status === "closing" || this.status === "closed") {
          return;
        }
        const disconnectError = createErrnoError(
          "Process launcher helper IPC disconnected unexpectedly",
          "EPIPE",
          -os.constants.errno.EPIPE,
        );
        if (!settledReady) {
          rejectReady(disconnectError);
          return;
        }
        this.handleUnexpectedDeath(disconnectError, false);
      });

      const initMessage: DaemonToHelperMessage = {
        type: "init",
        socketPath,
        tokenHex: this.token.toString("hex"),
      };

      try {
        helper.send(initMessage);
      } catch (sendError) {
        rejectReady(sendError instanceof Error ? sendError : new Error(String(sendError)));
      }
    });
  }

  private handleIncomingSocket(socket: net.Socket): void {
    let headerSettled = false;

    const headerTimer = setTimeout(() => {
      if (!headerSettled) {
        headerSettled = true;
        cleanupHeaderListeners();
        socket.destroy();
      }
    }, HEADER_READ_TIMEOUT_MS);
    headerTimer.unref();

    const cleanupHeaderListeners = (): void => {
      clearTimeout(headerTimer);
      socket.off("readable", onReadable);
      socket.off("end", onPrematureClose);
      socket.off("close", onPrematureClose);
      socket.off("error", onPrematureClose);
    };

    const onPrematureClose = (): void => {
      if (headerSettled) {
        return;
      }
      headerSettled = true;
      cleanupHeaderListeners();
      socket.destroy();
    };

    const onReadable = (): void => {
      if (headerSettled) {
        return;
      }
      const header = socket.read(SOCKET_HEADER_BYTE_LENGTH) as Buffer | null;
      if (!header) {
        return;
      }
      headerSettled = true;
      cleanupHeaderListeners();

      const decoded = decodeSocketHeader(header);
      if (!decoded || !timingSafeEqual(decoded.token, this.token)) {
        socket.destroy();
        return;
      }

      const entry = this.entries.get(decoded.id);
      if (!entry || !entry.handle.isActive) {
        socket.destroy();
        return;
      }

      entry.handle.attachSocket(decoded.fd, socket);
    };

    socket.on("readable", onReadable);
    socket.once("end", onPrematureClose);
    socket.once("close", onPrematureClose);
    socket.once("error", onPrematureClose);
  }

  private flushQueuedDispatches(): void {
    const queued = this.queuedDispatches.splice(0, this.queuedDispatches.length);
    for (const entry of queued) {
      if (!this.entries.has(entry.id) || !entry.handle.isActive) {
        this.entries.delete(entry.id);
        continue;
      }
      this.sendSpawnEntry(entry);
    }
  }

  private sendSpawnEntry(entry: SessionEntry): void {
    const helper = this.helper;
    if (!helper || !helper.connected) {
      this.entries.delete(entry.id);
      const error = createErrnoError(
        "Process launcher helper IPC is not connected",
        "EPIPE",
        -os.constants.errno.EPIPE,
        `spawn ${entry.payload.command}`,
        entry.payload.command,
      );
      process.nextTick(() => entry.handle.failBeforeSpawn(error));
      return;
    }

    this.armResponseTimer(entry);
    const message: DaemonToHelperMessage = {
      type: "spawn",
      ...entry.payload,
    };

    try {
      helper.send(message);
    } catch (sendError) {
      this.clearEntryTimers(entry);
      this.entries.delete(entry.id);
      const error =
        sendError instanceof Error
          ? (sendError as NodeJS.ErrnoException)
          : createErrnoError(String(sendError), "EPIPE", -os.constants.errno.EPIPE);
      process.nextTick(() => entry.handle.failBeforeSpawn(error));
    }
  }

  private armResponseTimer(entry: SessionEntry): void {
    this.clearEntryTimers(entry);
    const observedMessages = this.ipcMessagesReceived;
    entry.responseTimer = setTimeout(() => {
      entry.responseTimer = null;
      // Defer past one I/O poll so a queued IPC reply from a transient event-loop stall
      // is read before we treat the helper as wedged.
      entry.responseImmediate = setImmediate(() => {
        entry.responseImmediate = null;
        if (!entry.awaitingSpawned || !this.entries.has(entry.id)) {
          return;
        }
        if (
          this.ipcMessagesReceived > observedMessages &&
          entry.stallExtensions < MAX_STALL_EXTENSIONS
        ) {
          entry.stallExtensions += 1;
          this.armResponseTimer(entry);
          return;
        }
        this.handleSpawnTimeout(entry);
      });
    }, this.options.responseTimeoutMs);
  }

  private handleSpawnTimeout(entry: SessionEntry): void {
    this.clearEntryTimers(entry);
    this.entries.delete(entry.id);
    this.abandonedIds.set(entry.id, { detached: entry.payload.detached });

    this.options.logger?.warn?.(
      { command: entry.payload.command, timeoutMs: this.options.responseTimeoutMs },
      "Process launcher helper timed out acknowledging spawn; retiring helper",
    );
    this.options.onRetireRequested(this, "spawn_timeout");

    const error = createErrnoError(
      `Process launcher helper timed out after ${this.options.responseTimeoutMs}ms spawning ${entry.payload.command}`,
      "ETIMEDOUT",
      -os.constants.errno.ETIMEDOUT,
      `spawn ${entry.payload.command}`,
      entry.payload.command,
    );
    entry.handle.failBeforeSpawn(error);
    this.updateHelperRef();
    this.scheduleRetiredCleanupIfNeeded();
    this.maybeCloseRetired();
  }

  private handleHelperMessage(message: Exclude<HelperToDaemonMessage, { type: "ready" }>): void {
    if (message.type === "spawned") {
      const abandoned = this.abandonedIds.get(message.id);
      if (abandoned) {
        this.abandonedIds.delete(message.id);
        killProcessTarget(message.pid, abandoned.detached, "SIGKILL");
        this.maybeCloseRetired();
        return;
      }

      const entry = this.entries.get(message.id);
      if (!entry) {
        killProcessTarget(message.pid, false, "SIGKILL");
        return;
      }

      this.clearEntryTimers(entry);
      entry.awaitingSpawned = false;
      entry.handle.handleSpawned(message.pid);
      return;
    }

    if (message.type === "error") {
      if (this.abandonedIds.delete(message.id)) {
        this.maybeCloseRetired();
        return;
      }

      const entry = this.entries.get(message.id);
      if (!entry) {
        return;
      }

      this.clearEntryTimers(entry);
      this.entries.delete(message.id);
      entry.handle.failBeforeSpawn(deserializeSpawnError(message.error));
      this.updateHelperRef();
      this.maybeCloseRetired();
      return;
    }

    if (message.type === "socket_error") {
      if (this.abandonedIds.delete(message.id)) {
        this.maybeCloseRetired();
        return;
      }

      const entry = this.entries.get(message.id);
      if (!entry) {
        return;
      }

      this.clearEntryTimers(entry);
      this.entries.delete(message.id);
      this.updateHelperRef();
      entry.onSocketError(message.code, message.message);
      this.maybeCloseRetired();
      return;
    }

    if (message.type === "exit") {
      if (this.abandonedIds.delete(message.id)) {
        this.maybeCloseRetired();
        return;
      }

      const entry = this.entries.get(message.id);
      if (!entry) {
        return;
      }

      // Keep the entry registered until `handle` emits "close" (invoking `settleEntry`),
      // because direct Unix stdio sockets may still be arriving for fast-exiting children.
      this.clearEntryTimers(entry);
      entry.awaitingSpawned = false;
      entry.handle.handleExit(message.code, message.signal);
    }
  }

  private handleUnexpectedDeath(error: Error, failedDuringStart: boolean): void {
    if (this.unexpectedDeathHandled || this.status === "closing" || this.status === "closed") {
      return;
    }
    this.unexpectedDeathHandled = true;
    const wasStarting = failedDuringStart || this.status === "starting";
    this.status = "closed";
    this.helperPidValue = null;
    this.clearReadyTimer();
    this.clearRetiredCleanupTimer();

    if (this.helper && this.helper.exitCode === null && this.helper.signalCode === null) {
      try {
        this.helper.kill("SIGKILL");
      } catch {
        // Ignore already-dead helper.
      }
    }

    this.queuedDispatches.length = 0;
    this.abandonedIds.clear();

    const entriesToFail = Array.from(this.entries.values());
    this.entries.clear();

    this.closeServerQuietly();
    void this.cleanupSocketDir();
    this.options.onClosed(this, wasStarting);

    const crashError =
      error instanceof Error
        ? (error as NodeJS.ErrnoException)
        : createErrnoError(String(error), "EPIPE", -os.constants.errno.EPIPE);

    for (const entry of entriesToFail) {
      this.clearEntryTimers(entry);
      if (entry.handle.hasProcessExited) {
        continue;
      }
      if (entry.handle.pid === undefined) {
        entry.handle.failBeforeSpawn(crashError);
      } else {
        entry.handle.failAfterHelperCrash(crashError);
      }
    }
  }

  private async performClose(): Promise<void> {
    if (this.status === "closed") {
      return;
    }
    this.status = "closing";
    this.clearReadyTimer();
    this.clearRetiredCleanupTimer();

    const closeError = createErrnoError(
      "Process launcher was closed before command completed",
      "EPIPE",
      -os.constants.errno.EPIPE,
    );

    const queued = this.queuedDispatches.splice(0, this.queuedDispatches.length);
    for (const entry of queued) {
      this.clearEntryTimers(entry);
      this.entries.delete(entry.id);
      entry.handle.failBeforeSpawn(closeError);
    }

    const remainingEntries = Array.from(this.entries.values());
    for (const entry of remainingEntries) {
      this.clearEntryTimers(entry);
    }
    this.entries.clear();
    this.abandonedIds.clear();

    this.closeServerQuietly();

    const helper = this.helper;
    if (helper && helper.exitCode === null && helper.signalCode === null) {
      // Re-ref the helper while explicitly awaiting its shutdown so the event loop
      // does not exit before the socket directory is cleaned up.
      helper.ref();
      const exited = new Promise<void>((resolve) => {
        helper.once("exit", () => resolve());
      });

      if (helper.connected) {
        try {
          helper.send({ type: "close" } satisfies DaemonToHelperMessage);
        } catch {
          // Helper IPC may already be closing.
        }
        try {
          helper.disconnect();
        } catch {
          // Ignore disconnect race.
        }
      }

      let graceTimer: NodeJS.Timeout | null = null;
      const timedOut = await Promise.race([
        exited.then(() => false),
        new Promise<boolean>((resolve) => {
          graceTimer = setTimeout(() => resolve(true), CLOSE_GRACE_TIMEOUT_MS);
          graceTimer.unref();
        }),
      ]);
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
      }

      if (timedOut && helper.exitCode === null && helper.signalCode === null) {
        try {
          helper.kill("SIGKILL");
        } catch {
          // Ignore already-exited helper.
        }
        let killTimer: NodeJS.Timeout | null = null;
        await Promise.race([
          exited,
          new Promise<void>((resolve) => {
            killTimer = setTimeout(resolve, 500);
            killTimer.unref();
          }),
        ]);
        if (killTimer !== null) {
          clearTimeout(killTimer);
        }
      }
    }

    for (const entry of remainingEntries) {
      if (entry.handle.hasProcessExited || !entry.handle.isActive) {
        continue;
      }
      if (entry.handle.pid === undefined) {
        entry.handle.failBeforeSpawn(closeError);
      } else {
        entry.handle.failAfterHelperCrash(closeError);
      }
    }

    await this.cleanupSocketDir();
    this.helperPidValue = null;
    this.status = "closed";
    this.options.onClosed(this, false);
  }

  private scheduleRetiredCleanupIfNeeded(): void {
    if (this.status !== "retired" || this.retiredCleanupTimer !== null) {
      return;
    }
    if (this.entries.size > 0 || this.abandonedIds.size === 0) {
      return;
    }
    const deadlineMs = Math.max(this.options.responseTimeoutMs * 4, 2_000);
    this.retiredCleanupTimer = setTimeout(() => {
      this.retiredCleanupTimer = null;
      if (this.status === "retired" && this.entries.size === 0) {
        void this.close();
      }
    }, deadlineMs);
    this.retiredCleanupTimer.unref();
  }

  private maybeCloseRetired(): void {
    if (this.status !== "retired") {
      return;
    }
    if (this.entries.size === 0 && this.abandonedIds.size === 0) {
      void this.close();
      return;
    }
    this.scheduleRetiredCleanupIfNeeded();
  }

  private hasRefedActiveEntry(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.handle.isRefed && entry.handle.isActive) {
        return true;
      }
    }
    return false;
  }

  private clearEntryTimers(entry: SessionEntry): void {
    if (entry.responseTimer !== null) {
      clearTimeout(entry.responseTimer);
      entry.responseTimer = null;
    }
    if (entry.responseImmediate !== null) {
      clearImmediate(entry.responseImmediate);
      entry.responseImmediate = null;
    }
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  private clearRetiredCleanupTimer(): void {
    if (this.retiredCleanupTimer !== null) {
      clearTimeout(this.retiredCleanupTimer);
      this.retiredCleanupTimer = null;
    }
  }

  private closeServerQuietly(): void {
    try {
      this.server.close();
    } catch {
      // Server may not have started listening yet.
    }
  }

  private async cleanupSocketDir(): Promise<void> {
    const dir = this.socketDir;
    if (!dir) {
      return;
    }
    this.socketDir = null;
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      // Directory may already have been swept.
    }
  }
}
