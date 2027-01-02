import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { killProcessTarget, type ProxiedChildProcess } from "./proxied-child-process.js";
import {
  createErrnoError,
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

const WORKER_FILE_NAME = "process-launcher-worker.cjs";
const MAX_SUN_PATH_BYTES = 103;
const HEADER_READ_TIMEOUT_MS = 5_000;
const CLOSE_GRACE_TIMEOUT_MS = 2_000;
const DISCONNECT_EXIT_GRACE_MS = 100;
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

export interface HelperProcess {
  readonly connected: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly channel?: {
    ref?(): void;
    unref?(): void;
  } | null;
  on(event: "message", listener: (raw: unknown) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "disconnect", listener: () => void): this;
  send(message: DaemonToHelperMessage): boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  disconnect(): void;
  ref(): void;
  unref(): void;
}

export type SpawnHelperProcess = (
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly stdio: ["ignore", "ignore", "ignore", "ipc"];
  },
) => HelperProcess;

export interface ProxySessionOptions {
  readonly socketBaseDir?: string;
  readonly helperCommand?: HelperCommandSpec;
  readonly spawnHelper?: SpawnHelperProcess;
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
  attachTimer: NodeJS.Timeout | null;
  attachImmediate: NodeJS.Immediate | null;
  stallExtensions: number;
}

interface AbandonedSpawn {
  readonly detached: boolean;
}

type SessionStatus = "starting" | "ready" | "retired" | "closing" | "closed";

function buildHelperEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  for (const key of Object.keys(env)) {
    if (
      env[key] === undefined ||
      STRIPPED_HELPER_ENV_KEYS.has(key) ||
      key.startsWith("TSX_") ||
      key.startsWith("VITEST")
    ) {
      delete env[key];
    }
  }
  return env;
}

async function prepareDefaultHelper(socketDir: string): Promise<HelperCommandSpec> {
  // Inline source would let an unrelated pkill -f pattern match the shared helper.
  const workerPath = path.join(socketDir, WORKER_FILE_NAME);
  await writeFile(workerPath, WORKER_SOURCE, { mode: 0o600 });
  return { executable: process.execPath, args: [workerPath] };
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

export class ProxySession {
  private status: SessionStatus = "starting";
  private readonly token = randomBytes(TOKEN_BYTE_LENGTH);
  private socketDir: string | null = null;
  private readonly server: net.Server;
  private readonly options: ProxySessionOptions;
  private readonly entries = new Map<number, SessionEntry>();
  private readonly queuedDispatches: SessionEntry[] = [];
  private readonly abandonedIds = new Map<number, AbandonedSpawn>();
  private helper: HelperProcess | null = null;
  private helperPidValue: number | null = null;
  private nextRequestId = 1;
  private ipcMessagesReceived = 0;
  private socketActivitySeq = 0;
  private readyTimer: NodeJS.Timeout | null = null;
  private readyImmediate: NodeJS.Immediate | null = null;
  private retiredCleanupTimer: NodeJS.Timeout | null = null;
  private disconnectGraceTimer: NodeJS.Timeout | null = null;
  private disconnectGraceImmediate: NodeJS.Immediate | null = null;
  private pendingDisconnect: { ipcError: Error | null } | null = null;
  private unexpectedDeathHandled = false;
  private rejectReady: ((error: Error) => void) | null = null;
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
    return this.status === "ready" && this.pendingDisconnect === null ? this.helperPidValue : null;
  }

  get isAcceptingSpawns(): boolean {
    return (
      (this.status === "starting" || this.status === "ready") && this.pendingDisconnect === null
    );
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
      attachTimer: null,
      attachImmediate: null,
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

    if (this.status === "starting" && this.pendingDisconnect === null) {
      this.entries.set(id, entry);
      this.queuedDispatches.push(entry);
      this.updateHelperRef();
      return settleEntry;
    }

    if (this.status === "ready" && this.pendingDisconnect === null) {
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
      const command = this.options.helperCommand ?? (await prepareDefaultHelper(socketDir));
      if (this.status === "closing" || this.status === "closed") {
        await this.cleanupSocketDir();
        return;
      }
      await this.listenUnixSocket(socketPath);
      await this.spawnHelperAndWaitReady(socketPath, command);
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

  private spawnHelperAndWaitReady(socketPath: string, command: HelperCommandSpec): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const spawnHelper = this.options.spawnHelper ?? nodeSpawn;
      let helper: HelperProcess;
      try {
        helper = spawnHelper(command.executable, command.args, {
          env: buildHelperEnv(),
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
      } catch (spawnError) {
        reject(spawnError);
        return;
      }

      this.helper = helper;
      let settledReady = false;
      let settledDeath = false;

      const rejectReady = (error: Error): void => {
        if (settledReady) {
          return;
        }
        settledReady = true;
        settledDeath = true;
        this.rejectReady = null;
        this.clearReadyTimer();
        this.clearDisconnectGraceTimer();
        reject(error);
      };
      this.rejectReady = rejectReady;

      const resolveReady = (pid: number): void => {
        if (settledReady || this.pendingDisconnect !== null) {
          return;
        }
        settledReady = true;
        this.rejectReady = null;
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
        // Defer past one I/O poll so a queued IPC "ready" frame from a transient
        // daemon event-loop stall is read before failing helper startup.
        this.readyImmediate = setImmediate(() => {
          this.readyImmediate = null;
          rejectReady(
            createErrnoError(
              `Process launcher helper failed to become ready within ${this.options.responseTimeoutMs}ms`,
              "ETIMEDOUT",
              -os.constants.errno.ETIMEDOUT,
            ),
          );
        });
        this.readyImmediate.unref();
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

      const handleHelperDeath = (
        reason: "disconnect" | "exit",
        code: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        if (settledDeath) {
          return;
        }
        settledDeath = true;
        this.clearDisconnectGraceTimer();
        const message =
          reason === "disconnect"
            ? "Process launcher helper IPC disconnected unexpectedly"
            : "Process launcher helper exited unexpectedly";
        const ipcError = this.pendingDisconnect?.ipcError ?? null;
        const ipcContext =
          ipcError && code === null && signal === null ? `; IPC error: ${ipcError.message}` : "";
        const deathError = createErrnoError(
          `${message} (code=${String(code)}, signal=${String(signal)})${ipcContext}`,
          "EPIPE",
          -os.constants.errno.EPIPE,
        );
        if (!settledReady) {
          rejectReady(deathError);
          return;
        }
        this.handleUnexpectedDeath(deathError, false);
      };

      helper.on("error", (error: Error) => {
        if (settledDeath) {
          return;
        }
        if (this.pendingDisconnect !== null) {
          // Preserve IPC error details as fallback context while waiting for `exit`
          // to supply code/signal; settle only once when `exit` or the timer fires.
          this.pendingDisconnect.ipcError = error;
          return;
        }
        settledDeath = true;
        if (!settledReady) {
          rejectReady(error);
          return;
        }
        this.handleUnexpectedDeath(error, false);
      });

      helper.once("exit", (code, signal) => {
        handleHelperDeath(this.pendingDisconnect !== null ? "disconnect" : "exit", code, signal);
      });

      helper.once("disconnect", () => {
        if (
          settledDeath ||
          this.unexpectedDeathHandled ||
          this.status === "closing" ||
          this.status === "closed"
        ) {
          return;
        }
        this.pendingDisconnect = { ipcError: null };
        // Clear timers that can no longer succeed once IPC is gone so they cannot
        // race with the grace window and replace the terminating code/signal.
        this.clearReadyTimer();
        this.clearRetiredCleanupTimer();
        for (const entry of this.entries.values()) {
          this.clearEntryTimers(entry);
        }
        // On Linux a SIGKILLed helper can emit "disconnect" before "exit" reports
        // the terminating signal. Wait briefly (and past one I/O poll) for "exit"
        // so pending commands retain code/signal even across an event-loop stall,
        // with a bounded fallback when "exit" never arrives.
        this.clearDisconnectGraceTimer();
        this.disconnectGraceTimer = setTimeout(() => {
          this.disconnectGraceTimer = null;
          this.disconnectGraceImmediate = setImmediate(() => {
            this.disconnectGraceImmediate = null;
            handleHelperDeath("disconnect", helper.exitCode, helper.signalCode);
          });
          this.disconnectGraceImmediate.unref();
        }, DISCONNECT_EXIT_GRACE_MS);
        this.disconnectGraceTimer.unref();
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

  private get headerReadTimeoutMs(): number {
    return Math.min(this.options.responseTimeoutMs, HEADER_READ_TIMEOUT_MS);
  }

  private get attachTimeoutMs(): number {
    return Math.min(this.options.responseTimeoutMs, HEADER_READ_TIMEOUT_MS);
  }

  private handleIncomingSocket(socket: net.Socket): void {
    this.socketActivitySeq += 1;
    let headerSettled = false;
    let headerTimer: NodeJS.Timeout | null = null;
    let headerImmediate: NodeJS.Immediate | null = null;
    const headerTimeoutMs = this.headerReadTimeoutMs;

    const cleanupHeaderListeners = (): void => {
      if (headerTimer !== null) {
        clearTimeout(headerTimer);
        headerTimer = null;
      }
      if (headerImmediate !== null) {
        clearImmediate(headerImmediate);
        headerImmediate = null;
      }
      socket.off("readable", onReadable);
      socket.off("end", onPrematureEnd);
      socket.off("close", onPrematureClose);
      socket.off("error", onPrematureError);
    };

    const failPrematureHeader = (reason: string, error?: Error): void => {
      if (headerSettled) {
        return;
      }
      headerSettled = true;
      cleanupHeaderListeners();
      if (this.status !== "closing" && this.status !== "closed") {
        this.options.logger?.warn?.(
          {
            helperPid: this.helperPidValue,
            reason,
            readableLength: socket.readableLength,
            ...(error ? { err: error } : {}),
          },
          "Process launcher incoming stdio socket closed before header completed",
        );
      }
      socket.destroy();
    };

    const onPrematureEnd = (): void => failPrematureHeader("end");
    const onPrematureClose = (): void => failPrematureHeader("close");
    const onPrematureError = (error: Error): void => failPrematureHeader("error", error);

    headerTimer = setTimeout(() => {
      headerTimer = null;
      // Defer past one I/O poll so a daemon event-loop stall never destroys a
      // healthy socket whose 24-byte header is already buffered in the kernel.
      headerImmediate = setImmediate(() => {
        headerImmediate = null;
        if (headerSettled) {
          return;
        }
        headerSettled = true;
        cleanupHeaderListeners();
        this.options.logger?.warn?.(
          { helperPid: this.helperPidValue, timeoutMs: headerTimeoutMs },
          "Process launcher incoming stdio socket timed out reading header",
        );
        socket.destroy();
      });
      headerImmediate.unref();
    }, headerTimeoutMs);
    headerTimer.unref();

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
        this.options.logger?.warn?.(
          {
            helperPid: this.helperPidValue,
            headerLength: header.length,
            reason: decoded ? "invalid_token" : "invalid_header",
          },
          "Process launcher incoming stdio socket rejected invalid header",
        );
        socket.destroy();
        return;
      }

      const entry = this.entries.get(decoded.id);
      if (!entry || !entry.handle.isActive) {
        socket.destroy();
        return;
      }

      this.socketActivitySeq += 1;
      entry.handle.attachSocket(decoded.fd, socket);
      if (entry.handle.phase !== "spawning") {
        this.clearEntryTimers(entry);
      }
    };

    socket.on("readable", onReadable);
    socket.once("end", onPrematureEnd);
    socket.once("close", onPrematureClose);
    socket.once("error", onPrematureError);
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

  private armAttachTimer(entry: SessionEntry): void {
    this.clearEntryTimers(entry);
    const attachTimeoutMs = this.attachTimeoutMs;
    entry.attachTimer = setTimeout(() => {
      entry.attachTimer = null;
      // Defer across at least two idle I/O poll turns so a daemon event-loop stall lets
      // libuv accept queued Unix sockets (one per uv__io_poll turn in uv__server_io) and
      // read their 24-byte headers before timing out, while capping drain turns so heavy
      // unrelated traffic cannot starve a genuinely missing socket.
      const maxDrainTicks = Math.min(512, Math.max(16, this.entries.size * 4));
      let lastActivity = this.socketActivitySeq;
      let idleTicks = 0;
      let drainTicks = 0;

      const checkAttachAfterPoll = (): void => {
        entry.attachImmediate = null;
        if (entry.handle.phase !== "spawning" || !this.entries.has(entry.id)) {
          return;
        }
        drainTicks += 1;
        if (this.socketActivitySeq !== lastActivity) {
          lastActivity = this.socketActivitySeq;
          idleTicks = 0;
        } else {
          idleTicks += 1;
        }
        if (idleTicks < 2 && drainTicks < maxDrainTicks) {
          entry.attachImmediate = setImmediate(checkAttachAfterPoll);
          return;
        }
        this.handleAttachTimeout(entry, attachTimeoutMs);
      };

      entry.attachImmediate = setImmediate(checkAttachAfterPoll);
    }, attachTimeoutMs);
  }

  private handleAttachTimeout(entry: SessionEntry, attachTimeoutMs: number): void {
    const missingFds = entry.handle.missingAttachFds;
    this.options.logger?.warn?.(
      {
        command: entry.payload.command,
        pid: entry.handle.pid,
        missingFds,
        timeoutMs: attachTimeoutMs,
        helperPid: this.helperPidValue,
      },
      "Process launcher timed out attaching child stdio sockets",
    );

    if (!this.server.listening) {
      this.options.onRetireRequested(this, "socket_server_closed");
    }

    const error = createErrnoError(
      `Process launcher timed out after ${attachTimeoutMs}ms attaching stdio sockets [${missingFds.join(", ")}] for ${entry.payload.command}`,
      "ETIMEDOUT",
      -os.constants.errno.ETIMEDOUT,
      `spawn ${entry.payload.command}`,
      entry.payload.command,
    );
    entry.handle.failBeforeSpawn(error);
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
      if (entry.handle.phase === "spawning" && this.entries.has(entry.id)) {
        this.armAttachTimer(entry);
      }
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

      // Keep both the entry and any active pre-spawn attachTimer armed until `handle`
      // leaves "spawning": fast-exiting children still need their buffered stdio sockets
      // to attach, while genuinely lost sockets must settle at attachTimeoutMs.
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
    this.clearDisconnectGraceTimer();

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

    this.rejectReady?.(crashError);

    for (const entry of entriesToFail) {
      this.clearEntryTimers(entry);
      entry.handle.handleHelperLost(crashError);
    }
  }

  private async performClose(): Promise<void> {
    if (this.status === "closed") {
      return;
    }
    this.status = "closing";
    this.clearReadyTimer();
    this.clearRetiredCleanupTimer();
    this.clearDisconnectGraceTimer();

    const closeError = createErrnoError(
      "Process launcher was closed before command completed",
      "EPIPE",
      -os.constants.errno.EPIPE,
    );
    this.rejectReady?.(closeError);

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
      entry.handle.handleHelperLost(closeError);
    }

    await this.cleanupSocketDir();
    this.helperPidValue = null;
    this.status = "closed";
    this.options.onClosed(this, false);
  }

  private scheduleRetiredCleanupIfNeeded(): void {
    if (
      this.status !== "retired" ||
      this.retiredCleanupTimer !== null ||
      this.pendingDisconnect !== null
    ) {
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
    if (entry.attachTimer !== null) {
      clearTimeout(entry.attachTimer);
      entry.attachTimer = null;
    }
    if (entry.attachImmediate !== null) {
      clearImmediate(entry.attachImmediate);
      entry.attachImmediate = null;
    }
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (this.readyImmediate !== null) {
      clearImmediate(this.readyImmediate);
      this.readyImmediate = null;
    }
  }

  private clearRetiredCleanupTimer(): void {
    if (this.retiredCleanupTimer !== null) {
      clearTimeout(this.retiredCleanupTimer);
      this.retiredCleanupTimer = null;
    }
  }

  private clearDisconnectGraceTimer(): void {
    if (this.disconnectGraceTimer !== null) {
      clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
    if (this.disconnectGraceImmediate !== null) {
      clearImmediate(this.disconnectGraceImmediate);
      this.disconnectGraceImmediate = null;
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
