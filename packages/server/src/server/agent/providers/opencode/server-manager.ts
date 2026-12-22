import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import type { Logger } from "pino";

import { findExecutable } from "../../../../executable-resolution/executable-resolution.js";
import type { LaunchWrap } from "../../../../utils/launch-wrap.js";
import {
  spawnProcess,
  waitForSpawnedPid,
  type SpawnProcessOptions,
} from "../../../../utils/spawn.js";
import { terminateWithTreeKill, type ProcessTerminator } from "../../../../utils/tree-kill.js";
import type { ManagedProcessRegistry } from "../../../managed-processes/managed-processes.js";
import {
  defaultProviderExecutableError,
  createProviderEnv,
  resolveProviderCommandPrefix,
  type ProviderRuntimeSettings,
} from "../../provider-launch-config.js";
import { resolveOpenCodeHomeDir } from "./paths.js";
import {
  OpenCodeEventConsumer,
  type OpenCodeEventConsumerFactory,
  type OpenCodeEventSource,
} from "./event-consumer.js";

/** Budget for the OpenCode HTTP server to become usable after spawn. */
export const OPENCODE_SERVER_STARTUP_TIMEOUT_MS = 30_000;
/** One stalled SSE attempt plus enough time for the consumer's retry. */
export const OPENCODE_EVENT_STREAM_READY_TIMEOUT_MS = 45_000;
const OPENCODE_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 5_000;
const OPENCODE_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS = 1_000;
/** Catalog probes arrive seconds apart, and each cold start costs seconds. */
const OPENCODE_SERVER_IDLE_GRACE_MS = 60_000;

export interface OpenCodeServerAcquisition {
  environment: Record<string, string>;
  server: { port: number; url: string };
  events: OpenCodeEventSource;
  release: () => Promise<void>;
}

/** How a session's own server starts: the session's environment, behind the session's wrap. */
export interface OpenCodeDedicatedLaunch {
  env: Record<string, string>;
  wrap?: LaunchWrap;
  callerAgentId?: string;
}

export interface OpenCodeServerEnvOptions {
  callerAgentId?: string;
}

export interface OpenCodeServerManagerLike {
  acquireCurrent(signal?: AbortSignal): Promise<OpenCodeServerAcquisition>;
  acquireNew(signal?: AbortSignal): Promise<OpenCodeServerAcquisition>;
  acquireDedicated(launch: OpenCodeDedicatedLaunch): Promise<OpenCodeServerAcquisition>;
  acquireExisting(url: string): OpenCodeServerAcquisition | null;
  shutdown(): Promise<void>;
}

export interface OpenCodeServerGeneration {
  environment: Record<string, string>;
  process: ChildProcess;
  port: number;
  url: string;
  refCount: number;
  retired: boolean;
  ready: Promise<void>;
  events: OpenCodeEventConsumer;
  managedProcessId?: string;
  managedProcessRecord?: Promise<{ id: string } | null>;
  /** Armed while the shared server has no holder. */
  idleTimer?: ReturnType<typeof setTimeout>;
}

export type OpenCodePortAllocator = () => Promise<number>;
export type OpenCodeCommandPrefixResolver = () => Promise<{ command: string; args: string[] }>;
export type OpenCodeServerProcessSpawner = (
  command: string,
  args: string[],
  options: SpawnProcessOptions,
) => ChildProcess;

export interface OpenCodeServerManagerOptions {
  logger: Logger;
  baseEnv?: SpawnProcessOptions["baseEnv"];
  runtimeSettings?: ProviderRuntimeSettings;
  managedProcesses?: ManagedProcessRegistry;
  terminateProcess?: ProcessTerminator;
  portAllocator?: OpenCodePortAllocator;
  resolveCommandPrefix?: OpenCodeCommandPrefixResolver;
  resolveHomeDir?: () => string;
  spawnServerProcess?: OpenCodeServerProcessSpawner;
  createEventSource?: OpenCodeEventConsumerFactory;
  decorateServerEnv?: (
    env: Record<string, string>,
    options?: OpenCodeServerEnvOptions,
  ) => Record<string, string>;
  /** How long the shared server stays up after its last release. */
  idleGraceMs?: number;
}

interface RuntimeSettingsMismatch {
  existingRuntimeSettingsFingerprint: string;
  requestedRuntimeSettingsFingerprint: string;
  differingFields: string[];
  differingEnvKeys: string[];
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function fingerprintRuntimeSettings(settings: ProviderRuntimeSettings | undefined): string {
  return createHash("sha256")
    .update(canonicalJson(settings ?? {}))
    .digest("hex")
    .slice(0, 12);
}

function differingKeys(
  existing: Record<string, unknown> | undefined,
  requested: Record<string, unknown> | undefined,
): string[] {
  const keys = new Set([...Object.keys(existing ?? {}), ...Object.keys(requested ?? {})]);
  return [...keys]
    .filter((key) => canonicalJson(existing?.[key]) !== canonicalJson(requested?.[key]))
    .sort();
}

/**
 * Names which runtime settings differ without exposing their values: env values and command
 * arguments can carry credentials and must never reach the daemon log.
 */
function describeRuntimeSettingsMismatch(
  existing: ProviderRuntimeSettings | undefined,
  requested: ProviderRuntimeSettings | undefined,
): RuntimeSettingsMismatch {
  return {
    existingRuntimeSettingsFingerprint: fingerprintRuntimeSettings(existing),
    requestedRuntimeSettingsFingerprint: fingerprintRuntimeSettings(requested),
    differingFields: differingKeys(existing, requested),
    differingEnvKeys: differingKeys(existing?.env, requested?.env),
  };
}

export class OpenCodeServerManager implements OpenCodeServerManagerLike {
  private static instance: OpenCodeServerManager | null = null;
  private static exitHandlerRegistered = false;
  private currentServer: OpenCodeServerGeneration | null = null;
  private retiredServers = new Set<OpenCodeServerGeneration>();
  private startPromise: Promise<OpenCodeServerGeneration> | null = null;
  private newServerPromise: Promise<OpenCodeServerGeneration> | null = null;
  /** Startups that have not yet produced a generation; shutdown waits for them. */
  private readonly pendingStarts = new Set<Promise<OpenCodeServerGeneration>>();
  /** Terminations still under way; shutdown waits for them. */
  private readonly pendingStops = new Set<Promise<void>>();
  private readonly idleGraceMs: number;
  /**
   * Counts shutdowns. An operation that can start a server records the epoch it began in, and
   * spawning refuses once a shutdown has passed, so no process starts after cleanup returns. The
   * manager is a process-wide singleton, so operations that begin after shutdown still start.
   */
  private epoch = 0;
  private readonly logger: Logger;
  private readonly baseEnv?: SpawnProcessOptions["baseEnv"];
  private readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly runtimeSettingsKey: string;
  private readonly managedProcesses?: ManagedProcessRegistry;
  private readonly terminateProcess: ProcessTerminator;
  private readonly portAllocator: OpenCodePortAllocator;
  private readonly resolveCommandPrefix: OpenCodeCommandPrefixResolver;
  private readonly resolveHomeDir: () => string;
  private readonly spawnServerProcess: OpenCodeServerProcessSpawner;
  private readonly createEventSource: OpenCodeEventConsumerFactory;
  private readonly decorateServerEnv?: (
    env: Record<string, string>,
    options?: OpenCodeServerEnvOptions,
  ) => Record<string, string>;

  constructor(options: OpenCodeServerManagerOptions) {
    this.logger = options.logger;
    this.baseEnv = options.baseEnv;
    this.runtimeSettings = options.runtimeSettings;
    this.runtimeSettingsKey = JSON.stringify(this.runtimeSettings ?? {});
    this.managedProcesses = options.managedProcesses;
    this.terminateProcess = options.terminateProcess ?? terminateWithTreeKill;
    this.portAllocator = options.portAllocator ?? findAvailablePort;
    this.resolveCommandPrefix =
      options.resolveCommandPrefix ??
      (() => resolveProviderCommandPrefix(this.runtimeSettings?.command, resolveOpenCodeBinary));
    this.resolveHomeDir = options.resolveHomeDir ?? resolveOpenCodeHomeDir;
    this.spawnServerProcess = options.spawnServerProcess ?? spawnProcess;
    this.createEventSource =
      options.createEventSource ?? ((input) => new OpenCodeEventConsumer(input));
    this.decorateServerEnv = options.decorateServerEnv;
    this.idleGraceMs = options.idleGraceMs ?? OPENCODE_SERVER_IDLE_GRACE_MS;
  }

  static getInstance(
    logger: Logger,
    runtimeSettings?: ProviderRuntimeSettings,
    options: Omit<OpenCodeServerManagerOptions, "logger" | "runtimeSettings"> = {},
  ): OpenCodeServerManager {
    const nextSettingsKey = JSON.stringify(runtimeSettings ?? {});
    if (!OpenCodeServerManager.instance) {
      OpenCodeServerManager.instance = new OpenCodeServerManager({
        logger,
        runtimeSettings,
        ...options,
      });
      OpenCodeServerManager.registerExitHandler();
    } else if (OpenCodeServerManager.instance.runtimeSettingsKey !== nextSettingsKey) {
      logger.warn(
        describeRuntimeSettingsMismatch(
          OpenCodeServerManager.instance.runtimeSettings,
          runtimeSettings,
        ),
        "OpenCode server manager already initialized with different runtime settings",
      );
    }
    return OpenCodeServerManager.instance;
  }

  private static registerExitHandler(): void {
    if (OpenCodeServerManager.exitHandlerRegistered) {
      return;
    }
    OpenCodeServerManager.exitHandlerRegistered = true;

    const cleanup = () => {
      const instance = OpenCodeServerManager.instance;
      void instance?.shutdown();
    };

    process.on("exit", cleanup);
    process.on("SIGTERM", cleanup);
    process.on("SIGINT", cleanup);
  }

  async acquireCurrent(signal?: AbortSignal): Promise<OpenCodeServerAcquisition> {
    signal?.throwIfAborted();
    // Claim an idle server before yielding, so a concurrent rotation cannot stop it unheld.
    const idle = this.reusableServer();
    if (idle?.idleTimer) return this.acquireServer(idle);
    const server = await waitForServerAcquisition(this.getCurrentServer(), signal);
    signal?.throwIfAborted();
    return this.acquireServer(server);
  }

  async acquireNew(signal?: AbortSignal): Promise<OpenCodeServerAcquisition> {
    signal?.throwIfAborted();
    const server = await waitForServerAcquisition(this.getNewServer(), signal);
    signal?.throwIfAborted();
    return this.acquireServer(server);
  }

  async acquireDedicated(launch: OpenCodeDedicatedLaunch): Promise<OpenCodeServerAcquisition> {
    const server = await this.startServer({ launch, epoch: this.epoch });
    server.retired = true;
    this.retiredServers.add(server);
    const acquisition = this.acquireServer(server);
    try {
      await server.ready;
      return acquisition;
    } catch (error) {
      await acquisition.release();
      throw error;
    }
  }

  acquireExisting(url: string): OpenCodeServerAcquisition | null {
    const server = this.findLiveServerByUrl(url);
    return server ? this.acquireServer(server) : null;
  }

  private findLiveServerByUrl(url: string): OpenCodeServerGeneration | null {
    const servers = [
      ...(this.currentServer ? [this.currentServer] : []),
      ...Array.from(this.retiredServers),
    ];
    return servers.find((server) => server.url === url && this.isServerLive(server)) ?? null;
  }

  private isServerLive(server: OpenCodeServerGeneration): boolean {
    return (
      !server.process.killed &&
      server.process.exitCode === null &&
      server.process.signalCode === null
    );
  }

  private acquireServer(server: OpenCodeServerGeneration): OpenCodeServerAcquisition {
    this.cancelIdleTimer(server);
    server.refCount += 1;
    let releasePromise: Promise<void> | null = null;
    return {
      server: { port: server.port, url: server.url },
      events: server.events,
      environment: server.environment,
      release: async () => {
        if (releasePromise) {
          return releasePromise;
        }
        releasePromise = this.releaseServer(server);
        return releasePromise;
      },
    };
  }

  private async releaseServer(server: OpenCodeServerGeneration): Promise<void> {
    server.refCount = Math.max(0, server.refCount - 1);
    if (server.refCount > 0) {
      return;
    }

    if (this.currentServer === server && !server.retired && this.isServerLive(server)) {
      this.startIdleTimer(server);
      return;
    }
    await this.stopUnheldServer(server);
  }

  private startIdleTimer(server: OpenCodeServerGeneration): void {
    server.idleTimer = setTimeout(() => {
      void this.stopUnheldServer(server).catch((error: unknown) => {
        this.logger.warn({ err: error }, "Failed to stop idle OpenCode server");
      });
    }, this.idleGraceMs);
    server.idleTimer.unref();
  }

  private cancelIdleTimer(server: OpenCodeServerGeneration): void {
    clearTimeout(server.idleTimer);
    server.idleTimer = undefined;
  }

  private async stopUnheldServer(server: OpenCodeServerGeneration): Promise<void> {
    if (this.currentServer === server) {
      this.currentServer = null;
      server.retired = true;
    }
    if (!server.retired) {
      return;
    }

    this.retiredServers.delete(server);
    this.logger.info(generationLogContext(server), "OpenCode server generation released");
    await this.killServer(server);
  }

  private async getNewServer(): Promise<OpenCodeServerGeneration> {
    if (this.newServerPromise) {
      return this.newServerPromise;
    }

    const epoch = this.epoch;
    this.newServerPromise = Promise.resolve()
      .then(async () => {
        await this.rotateCurrentServer();
        const server = await this.startServer({ epoch });
        if (!server.retired) {
          this.currentServer = server;
        }
        await server.ready;
        return server;
      })
      .finally(() => {
        this.newServerPromise = null;
      });
    return this.newServerPromise;
  }

  /** The current server a new caller may join. A refresh under way replaces it first. */
  private reusableServer(): OpenCodeServerGeneration | null {
    const server = this.currentServer;
    if (this.newServerPromise || !server || !this.isServerLive(server)) return null;
    return server;
  }

  private async getCurrentServer(): Promise<OpenCodeServerGeneration> {
    if (this.newServerPromise) {
      return this.newServerPromise;
    }

    if (this.startPromise) {
      const server = await this.startPromise;
      await server.ready;
      return server;
    }

    const reusable = this.reusableServer();
    if (reusable) {
      await reusable.ready;
      return reusable;
    }

    this.startPromise = this.startServer({ epoch: this.epoch }).then((server) => {
      if (!server.retired) {
        this.currentServer = server;
      }
      return server;
    });
    const currentStart = this.startPromise;
    const result = await currentStart.finally(() => {
      if (this.startPromise === currentStart) {
        this.startPromise = null;
      }
    });
    await result.ready;
    return result;
  }

  private async rotateCurrentServer(): Promise<void> {
    const existing = this.currentServer;
    if (existing) {
      existing.retired = true;
      this.retiredServers.add(existing);
      this.currentServer = null;
      this.logger.info(generationLogContext(existing), "OpenCode server generation retired");
      await this.cleanupRetiredServers();
    }
    if (this.startPromise) {
      const pending = await this.startPromise;
      pending.retired = true;
      this.retiredServers.add(pending);
      this.currentServer = null;
      this.logger.info(generationLogContext(pending), "OpenCode server generation retired");
      await this.cleanupRetiredServers();
    }
  }

  private startServer(options: {
    launch?: OpenCodeDedicatedLaunch;
    epoch: number;
  }): Promise<OpenCodeServerGeneration> {
    const start = this.spawnServer(options);
    this.pendingStarts.add(start);
    const forget = () => this.pendingStarts.delete(start);
    start.then(forget, forget);
    return start;
  }

  private async spawnServer(options: {
    launch?: OpenCodeDedicatedLaunch;
    epoch: number;
  }): Promise<OpenCodeServerGeneration> {
    const launchEnv = options.launch?.env;
    const port = await this.portAllocator();
    const url = `http://127.0.0.1:${port}`;
    const launchPrefix = await this.resolveCommandPrefix();
    const serverArgs = [...launchPrefix.args, "serve", "--port", String(port)];
    // Use a neutral OpenCode home as the server cwd. Launching from the user's
    // home directory causes OpenCode to treat it as the default workspace and
    // index the entire home tree.
    const serverCwd = this.resolveHomeDir();
    mkdirSync(serverCwd, { recursive: true });

    const existingConfigContent =
      launchEnv?.OPENCODE_CONFIG_CONTENT ??
      this.runtimeSettings?.env?.OPENCODE_CONFIG_CONTENT ??
      (typeof this.baseEnv?.OPENCODE_CONFIG_CONTENT === "string"
        ? this.baseEnv.OPENCODE_CONFIG_CONTENT
        : process.env.OPENCODE_CONFIG_CONTENT);
    const bridgeEnv = this.decorateServerEnv?.(
      existingConfigContent ? { OPENCODE_CONFIG_CONTENT: existingConfigContent } : {},
      options.launch?.callerAgentId ? { callerAgentId: options.launch.callerAgentId } : undefined,
    );
    const environment = createProviderEnv({
      baseEnv: this.baseEnv,
      runtimeSettings: this.runtimeSettings,
      overlays: [launchEnv, bridgeEnv],
    });
    if (options.epoch !== this.epoch) throw new Error("OpenCode server manager shut down");
    const serverProcess = this.spawnServerProcess(launchPrefix.command, serverArgs, {
      cwd: serverCwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      baseEnv: environment,
      wrap: options.launch?.wrap,
    });
    const managedProcessRecord = this.recordManagedServerProcess({
      process: serverProcess,
      command: launchPrefix.command,
      args: serverArgs,
      port,
    });
    let resolveProcessExit!: (error: Error) => void;
    const processExit = new Promise<Error>((resolve) => {
      resolveProcessExit = resolve;
    });
    let resolveListening!: () => void;
    let rejectListening!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveListening = resolve;
      rejectListening = reject;
    });
    const server: OpenCodeServerGeneration = {
      environment,
      process: serverProcess,
      port,
      url,
      refCount: 0,
      retired: false,
      ready: Promise.resolve(),
      events: this.createEventSource({
        serverUrl: url,
        processExit,
        logger: this.logger,
        listening: ready,
      }),
      managedProcessRecord,
    };
    this.logger.info(
      { ...generationLogContext(server), dedicated: options.launch !== undefined },
      "OpenCode server generation started",
    );
    void managedProcessRecord.then((record) => {
      if (record && server.managedProcessRecord === managedProcessRecord) {
        server.managedProcessId = record.id;
      }
      return undefined;
    });

    let started = false;
    let settled = false;
    let stderrBuffer = "";
    let stdoutBuffer = "";
    const STARTUP_BUFFER_CAP = 8192;
    const appendCapped = (current: string, chunk: string): string => {
      if (current.length >= STARTUP_BUFFER_CAP) {
        return current;
      }
      const remaining = STARTUP_BUFFER_CAP - current.length;
      return current + chunk.slice(0, remaining);
    };
    const buildStartupErrorMessage = (headline: string): string => {
      const sections = [headline];
      const stderrTrimmed = stderrBuffer.trim();
      if (stderrTrimmed.length > 0) {
        sections.push(`stderr: ${stderrTrimmed}`);
      }
      const stdoutTrimmed = stdoutBuffer.trim();
      if (stdoutTrimmed.length > 0) {
        sections.push(`stdout: ${stdoutTrimmed}`);
      }
      return sections.join("\n");
    };

    {
      let timeout: ReturnType<typeof setTimeout>;
      const failStartup = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        rejectListening(error);
      };
      timeout = setTimeout(() => {
        if (!started) {
          failStartup(new Error(buildStartupErrorMessage("OpenCode server startup timeout")));
        }
      }, OPENCODE_SERVER_STARTUP_TIMEOUT_MS);

      serverProcess.stdout?.on("data", (data: Buffer) => {
        const output = data.toString();
        stdoutBuffer = appendCapped(stdoutBuffer, output);
        if (output.includes("listening on") && !settled) {
          started = true;
          settled = true;
          clearTimeout(timeout);
          resolveListening();
        }
      });

      serverProcess.stderr?.on("data", (data: Buffer) => {
        const output = data.toString();
        stderrBuffer = appendCapped(stderrBuffer, output);
        this.logger.error({ stderr: output.trim() }, "OpenCode server stderr");
      });

      serverProcess.on("error", (error) => {
        const headline = error instanceof Error ? error.message : String(error);
        failStartup(new Error(buildStartupErrorMessage(headline)));
      });

      serverProcess.on("exit", (code, signal) => {
        this.logger.info(
          { ...generationLogContext(server), code, signal },
          "OpenCode server generation exited",
        );
        this.cancelIdleTimer(server);
        resolveProcessExit(new Error(`OpenCode server exited with code ${code}`));
        this.removeManagedServerRecord(server);
        if (!started) {
          failStartup(
            new Error(buildStartupErrorMessage(`OpenCode server exited with code ${code}`)),
          );
        }
        if (this.currentServer?.process === serverProcess) {
          this.currentServer = null;
        }
        for (const retired of Array.from(this.retiredServers)) {
          if (retired.process === serverProcess) {
            this.retiredServers.delete(retired);
          }
        }
      });
    }

    server.ready = ready.catch(async (error) => {
      await this.killServer(server);
      if (this.currentServer === server) {
        this.currentServer = null;
      }
      this.retiredServers.delete(server);
      throw error;
    });

    return server;
  }

  async shutdown(): Promise<void> {
    this.epoch += 1;
    // Startups begun before this point either refuse to spawn or have spawned; collect them.
    const started = await Promise.allSettled(this.pendingStarts);
    const servers = new Set([
      ...(this.currentServer ? [this.currentServer] : []),
      ...Array.from(this.retiredServers),
      ...started.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])),
    ]);
    for (const server of servers) {
      this.logger.info(generationLogContext(server), "OpenCode server generation stopping");
      void this.killServer(server);
    }
    // Includes stops that a release, rotation or idle expiry already began.
    await Promise.all(this.pendingStops);
    this.currentServer = null;
    this.retiredServers.clear();
  }

  private async cleanupRetiredServers(): Promise<void> {
    const cleanup: Promise<void>[] = [];
    for (const server of Array.from(this.retiredServers)) {
      if (server.refCount === 0) {
        this.retiredServers.delete(server);
        cleanup.push(this.killServer(server));
      }
    }
    await Promise.all(cleanup);
  }

  private killServer(server: OpenCodeServerGeneration): Promise<void> {
    // A stopping server takes no grace period, whoever releases it next.
    server.retired = true;
    this.cancelIdleTimer(server);
    const stop = this.terminateServer(server);
    this.pendingStops.add(stop);
    const forget = () => this.pendingStops.delete(stop);
    stop.then(forget, forget);
    return stop;
  }

  private async terminateServer(server: OpenCodeServerGeneration): Promise<void> {
    await server.events.close();
    if (
      (server.process.exitCode !== null && server.process.exitCode !== undefined) ||
      (server.process.signalCode !== null && server.process.signalCode !== undefined)
    ) {
      return;
    }
    const result = await this.terminateProcess(server.process, {
      gracefulTimeoutMs: OPENCODE_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      forceTimeoutMs: OPENCODE_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS,
      onForceSignal: () => {
        this.logger.warn(
          { timeoutMs: OPENCODE_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS },
          "OpenCode server did not exit after SIGTERM; sending SIGKILL",
        );
      },
    });
    if (result === "kill-timeout") {
      this.logger.warn(
        { timeoutMs: OPENCODE_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS },
        "OpenCode server did not report exit after SIGKILL",
      );
    }
    if (server.managedProcessId) {
      await this.removeManagedProcessId(server.managedProcessId);
      server.managedProcessId = undefined;
      server.managedProcessRecord = undefined;
    } else {
      this.removeManagedServerRecord(server);
    }
  }

  private async recordManagedServerProcess(options: {
    process: ChildProcess;
    command: string;
    args: string[];
    port: number;
  }): Promise<{ id: string } | null> {
    if (!this.managedProcesses) {
      return null;
    }
    const pid = await waitForSpawnedPid(options.process);
    if (pid === null || pid <= 0) {
      return null;
    }

    try {
      return await this.managedProcesses.record({
        owner: { provider: "opencode", kind: "helper-server" },
        pid,
        command: options.command,
        args: options.args,
        metadata: { port: options.port },
      });
    } catch (error) {
      this.logger.warn(
        { err: error, pid, port: options.port },
        "Failed to record OpenCode helper process",
      );
      return null;
    }
  }

  private removeManagedProcessRecordWhenResolved(record: Promise<{ id: string } | null>): void {
    void record.then((resolved) => {
      if (resolved) {
        return this.removeManagedProcessId(resolved.id);
      }
      return undefined;
    });
  }

  private removeManagedServerRecord(server: OpenCodeServerGeneration): void {
    const record = server.managedProcessRecord;
    server.managedProcessRecord = undefined;
    if (server.managedProcessId) {
      void this.removeManagedProcessId(server.managedProcessId);
      server.managedProcessId = undefined;
      return;
    }
    if (record) {
      this.removeManagedProcessRecordWhenResolved(record);
    }
  }

  private async removeManagedProcessId(id: string): Promise<void> {
    try {
      await this.managedProcesses?.remove(id);
    } catch (error) {
      this.logger.warn({ err: error, id }, "Failed to remove OpenCode helper process record");
    }
  }
}

function generationLogContext(server: OpenCodeServerGeneration): Record<string, unknown> {
  return {
    pid: server.process.pid,
    port: server.port,
    url: server.url,
    refCount: server.refCount,
    retired: server.retired,
  };
}

async function waitForServerAcquisition<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await operation;
  let handleAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    handleAbort = () => reject(signal.reason);
    signal.addEventListener("abort", handleAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    if (handleAbort) signal.removeEventListener("abort", handleAbort);
  }
}

async function resolveOpenCodeBinary(): Promise<string> {
  const found = await findExecutable("opencode");
  if (!found) {
    throw await defaultProviderExecutableError(
      "opencode",
      "OpenCode binary not found. Install OpenCode (https://github.com/opencode-ai/opencode) and ensure it is available in your shell PATH.",
    );
  }

  if (process.platform === "win32" && path.extname(found).toLowerCase() === ".cmd") {
    const packageDirectories = [
      path.join(path.dirname(found), "node_modules", "opencode-ai"),
      path.join(path.dirname(found), "..", "opencode-ai"),
    ];
    for (const packageDirectory of packageDirectories) {
      const bundledBinary = path.join(packageDirectory, "bin", "opencode.exe");
      if (await pathExists(bundledBinary)) return bundledBinary;

      // Newer npm releases keep the executable in a platform dependency.
      // Resolve from the CLI package so nested installs and pnpm both work.
      try {
        const require = createRequire(path.join(packageDirectory, "package.json"));
        return require.resolve(`opencode-windows-${process.arch}/bin/opencode.exe`);
      } catch {
        // Try the other npm layout before retaining the original command.
      }
    }

    console.warn(
      "[opencode-server] Found opencode.cmd but could not resolve the real opencode.exe. " +
        "The process may not be properly terminated on exit. Path: %s",
      found,
    );
  }

  return found;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function findAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === "object" && address) {
          resolve(address.port);
        } else {
          reject(new Error("Failed to allocate port"));
        }
      });
    });
    server.on("error", reject);
  });
}
