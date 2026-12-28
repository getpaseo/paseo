import pLimit from "p-limit";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { DaemonCaller } from "./authorization/index.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import type { TerminalSession } from "../terminal/terminal.js";
import { NoTerminalWorkerAvailableError } from "../terminal/terminal-worker-pool.js";
import type {
  WorkspaceLaunchEndpointPayload,
  WorkspaceLaunchPayload,
} from "@getpaseo/protocol/messages";
import type {
  PaseoConfig,
  PaseoServicePortAllocation,
} from "@getpaseo/protocol/paseo-config-schema";
import { getWorkspaceServicePortAllocation } from "@getpaseo/protocol/paseo-config-schema";
import type { ProjectConfigStore } from "../utils/paseo-config-file.js";
import {
  type PrepareWorktreeLifecycleCommand,
  getExplicitWorkspaceServicePorts,
  getWorkspaceLaunchConfigs,
  paseoConfigParseError,
} from "../utils/worktree.js";
import {
  adoptWorkspaceServicePort,
  getAllReservedWorkspaceServicePorts,
  releaseWorkspaceServicePort,
  releaseWorkspaceServicePorts,
  releaseWorkspaceServicePortPlan,
} from "./workspace-service-port-registry.js";
import {
  buildStringCommandShellInvocation,
  type StringCommandShellInvocation,
} from "../utils/string-command-shell.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import type {
  WorkspaceRuntimeEnvironment,
  WorkspaceRuntimeEnvironmentService,
} from "./workspace-runtime-environment.js";
import { connectToLocalService, requestLocalService } from "./local-service-connection.js";

const LAUNCH_ENDPOINT_SCAN_INTERVAL_MS = 2_000;
const LAUNCH_ENDPOINT_PROBE_CONCURRENCY = 16;
const LAUNCH_ENDPOINT_PROBE_TIMEOUT_MS = 300;
const HTTP_RETRY_INITIAL_MS = 5_000;
const HTTP_RETRY_MAX_MS = 60_000;

export interface WorkspaceLaunchContext {
  workspaceId: string;
  workspaceDirectory: string;
  /**
   * Launches are project runtime definitions: Project Settings writes them at
   * the source checkout and they are available from every workspace. Scripts
   * remain worktree-scoped, so this is intentionally separate from cwd.
   */
  projectConfigDirectory?: string;
  projectSlug: string;
  branchName: string | null;
}

interface WorkspaceLaunchStartOptions {
  caller?: DaemonCaller;
  prepareCommand?: PrepareWorktreeLifecycleCommand;
}

export interface WorkspaceLaunchService {
  buildSnapshot(context: WorkspaceLaunchContext): Promise<WorkspaceLaunchPayload[]>;
  start(
    context: WorkspaceLaunchContext,
    launchName: string,
    options?: WorkspaceLaunchStartOptions,
  ): Promise<WorkspaceLaunchPayload>;
  stop(context: WorkspaceLaunchContext, launchName: string): Promise<WorkspaceLaunchPayload>;
  runWorkspaceOperation<T>(workspaceId: string, operation: () => Promise<T>): Promise<T>;
  disposeWorkspace(workspaceId: string): Promise<void>;
}

interface WorkspaceLaunchRuntime {
  launchName: string;
  command: string;
  lifecycle: "running" | "stopped";
  terminalId: string | null;
  exitCode: number | null;
  environment: WorkspaceRuntimeEnvironment;
  context: WorkspaceLaunchContext;
  endpoints: Map<number, LaunchEndpointRuntime>;
  stopListener: (() => void) | null;
  monitor: ReturnType<typeof setInterval> | null;
  scanInFlight: boolean;
}

interface LaunchEndpointRuntime {
  protocol: "http" | "tcp";
  httpRetry?: { delayMs: number; retryAt: number };
}

interface PreparedWorkspaceLaunch {
  caller?: DaemonCaller;
  launchName: string;
  command: string;
  invocation: StringCommandShellInvocation;
  environment: WorkspaceRuntimeEnvironment;
  context: WorkspaceLaunchContext;
}

export interface WorkspaceLaunchEndpointProbe {
  probeTcp(port: number): Promise<boolean>;
  probeHttp(port: number): Promise<boolean>;
}

export interface WorkspaceLaunchManagerDependencies {
  terminalManager: TerminalManager | null;
  projectConfigStore: Pick<ProjectConfigStore, "read">;
  closeScriptTunnel?: (workspaceId: string, scriptName: string) => Promise<void>;
  emitScriptStatus?: (workspaceId: string) => Promise<void>;
  workspaceRuntimeEnvironment: Pick<
    WorkspaceRuntimeEnvironmentService,
    "get" | "ensure" | "adopt" | "release"
  >;
  assertAutomationAllowed: (workspaceId: string) => Promise<void>;
  scriptRuntimeStore?: WorkspaceScriptRuntimeStore | null;
  getGlobalServicePorts?: () => Promise<PaseoServicePortAllocation | undefined>;
  getSiblingWorkspaceIds?: (workspaceId: string) => Promise<readonly string[]>;
  emitWorkspaceUpdates?: (workspaceIds: Iterable<string>) => Promise<void>;
  /** Injected by tests so listener lifecycle races can be reproduced deterministically. */
  endpointProbe?: WorkspaceLaunchEndpointProbe;
  /** Injected by tests so HTTP retry schedules can advance without changing the global clock. */
  now?: () => number;
  logger: Logger;
}

/**
 * Runs one selected workspace runtime at a time. It deliberately owns only the
 * launch terminal and endpoint discovery; Docker Compose and child processes
 * stay under the user's entrypoint rather than becoming a second process
 * supervisor inside Paseo.
 */
export class WorkspaceLaunchManager implements WorkspaceLaunchService {
  private detached = false;
  private readonly runtimes = new Map<string, Map<string, WorkspaceLaunchRuntime>>();
  private readonly activeLaunches = new Map<string, string>();
  private readonly operationChains = new Map<string, Promise<unknown>>();
  private readonly pendingLaunchCreations = new Map<string, string>();
  private readonly recoveredServiceExitSubscriptions = new Set<() => void>();
  private readonly endpointProbe: WorkspaceLaunchEndpointProbe;
  private readonly endpointProbeLimit = pLimit(LAUNCH_ENDPOINT_PROBE_CONCURRENCY);
  private readonly now: () => number;

  constructor(private readonly deps: WorkspaceLaunchManagerDependencies) {
    this.endpointProbe = deps.endpointProbe ?? { probeTcp, probeHttp };
    this.now = deps.now ?? Date.now;
  }

  /** Leave worker-owned terminals running for adoption but release this daemon's observers. */
  detach(): void {
    this.detached = true;
    for (const unsubscribe of this.recoveredServiceExitSubscriptions) unsubscribe();
    this.recoveredServiceExitSubscriptions.clear();
    for (const group of this.runtimes.values())
      for (const runtime of group.values()) {
        if (runtime.monitor) clearInterval(runtime.monitor);
        runtime.monitor = null;
        runtime.stopListener?.();
        runtime.stopListener = null;
      }
  }

  /** Bootstrap calls this before exposing any command or service allocation. */
  async initialize(
    contexts: readonly WorkspaceLaunchContext[],
    archivedWorkspaceIds: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const terminalManager = this.deps.terminalManager;
    if (!terminalManager || terminalManager.getUnavailableError?.()) return;

    const terminals = new Map<string, TerminalSession>();
    for (const directory of terminalManager.listDirectories()) {
      for (const terminal of await terminalManager.getTerminals(directory)) {
        if (this.ownsPorts(terminal)) {
          terminals.set(terminal.id, terminal);
        }
      }
    }
    for (const terminal of terminalManager.getClosingTerminals?.() ?? []) {
      if (this.ownsPorts(terminal)) terminals.set(terminal.id, terminal);
    }
    // Restore service leases and entire blocks, including ports not listening yet,
    // before resuming monitoring or allowing another workspace to allocate.
    for (const captured of terminals.values()) {
      await this.runExclusive(captured.workspaceId, async () => {
        // Reconciliation can remove a captured terminal before recovery gets the queue.
        const terminal =
          terminalManager.getTerminal(captured.id) ??
          terminalManager.getClosingTerminals?.().find((entry) => entry.id === captured.id);
        if (!terminal || terminal.workspaceId !== captured.workspaceId) return;
        if (
          terminal.workspaceServicePort !== undefined &&
          terminal.workspaceScriptName !== undefined
        ) {
          await adoptWorkspaceServicePort({
            workspaceId: terminal.workspaceId,
            scriptName: terminal.workspaceScriptName,
            port: terminal.workspaceServicePort,
          });
        }
        // COMPAT(workspaceLaunchPortBlock): added in v0.15.0, remove after 2027-05-05 once pre-metadata launch workers drain.
        const metadata = terminal.workspacePortBlock ?? terminal.workspaceLaunch;
        if (!metadata) return;
        await this.deps.workspaceRuntimeEnvironment.adopt({
          workspaceId: terminal.workspaceId,
          portBase: metadata.portBase,
          portCount: metadata.portCount,
        });
      });
    }
    for (const workspaceId of new Set(
      [...terminals.values()].map((terminal) => terminal.workspaceId),
    )) {
      if (!archivedWorkspaceIds.has(workspaceId)) continue;
      try {
        await this.disposeWorkspace(workspaceId);
      } catch (error) {
        this.deps.logger.warn(
          { err: error, workspaceId },
          "Failed to close archived workspace launch owners",
        );
      }
    }
    const contextsById = new Map(contexts.map((context) => [context.workspaceId, context]));
    for (const captured of terminals.values()) {
      await this.runExclusive(captured.workspaceId, async () => {
        const terminal = terminalManager.getTerminal(captured.id);
        if (!terminal || terminal.workspaceId !== captured.workspaceId) return;
        const context = contextsById.get(terminal.workspaceId);
        if (!context) return;
        if (terminal.workspaceLaunch) {
          this.recoverTerminal(context, terminal);
        } else {
          this.recoverServiceTerminal(terminal);
        }
      });
    }
  }

  async buildSnapshot(context: WorkspaceLaunchContext): Promise<WorkspaceLaunchPayload[]> {
    const launchConfigNames = await this.readLaunchConfigNames(this.getConfigDirectory(context));
    const configuredNames = new Set(launchConfigNames);
    const workspaceRuntimes = this.runtimes.get(context.workspaceId);
    for (const [name, runtime] of workspaceRuntimes ?? []) {
      if (
        launchConfigNames === null ||
        runtime.lifecycle === "running" ||
        configuredNames.has(name)
      ) {
        configuredNames.add(name);
        continue;
      }
      // Only a successful config read can confirm removal; a transient editor
      // write must not discard a stopped launch's retained output.
      if (runtime.terminalId) {
        this.deps.terminalManager?.killTerminal(runtime.terminalId);
      }
      workspaceRuntimes?.delete(name);
    }
    if (workspaceRuntimes?.size === 0) {
      this.runtimes.delete(context.workspaceId);
    }

    return Array.from(configuredNames)
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
      .map((launchName) => this.toPayload(context, launchName));
  }

  async start(
    context: WorkspaceLaunchContext,
    launchName: string,
    options: WorkspaceLaunchStartOptions = {},
  ): Promise<WorkspaceLaunchPayload> {
    // Reconcile each sibling before taking this workspace's operation lock.
    // Concurrent sibling launches must never hold one lock while waiting on the other.
    await this.reconcileSiblingServicePorts(context, launchName);
    return await this.runExclusive(context.workspaceId, async () => {
      // Archive/disposal can finish while this request waits behind another operation.
      await this.deps.assertAutomationAllowed(context.workspaceId);
      return await this.startInternal(context, launchName, options);
    });
  }

  private async reconcileSiblingServicePorts(
    context: WorkspaceLaunchContext,
    launchName: string,
  ): Promise<void> {
    if (!this.deps.getSiblingWorkspaceIds) return;
    await this.deps.assertAutomationAllowed(context.workspaceId);
    const result = await this.deps.projectConfigStore.read(this.getConfigDirectory(context));
    if (!result.ok) throw paseoConfigParseError(result);
    if (!getWorkspaceLaunchConfigs(result.config).has(launchName)) return;
    for (const workspaceId of await this.deps.getSiblingWorkspaceIds(context.workspaceId)) {
      if (workspaceId === context.workspaceId) continue;
      await this.runExclusive(workspaceId, async () => {
        const terminals = await this.getWorkspaceTerminals(workspaceId);
        const suppressed = this.getSuppressedServiceNames(
          { workspaceId },
          result.config,
          null,
          terminals,
        );
        await releaseWorkspaceServicePorts(workspaceId, Array.from(suppressed));
      });
    }
  }

  private async startInternal(
    context: WorkspaceLaunchContext,
    launchName: string,
    { caller, prepareCommand }: WorkspaceLaunchStartOptions,
  ): Promise<WorkspaceLaunchPayload> {
    const configResult = await this.deps.projectConfigStore.read(this.getConfigDirectory(context));
    if (!configResult.ok) {
      throw paseoConfigParseError(configResult);
    }
    const config = getWorkspaceLaunchConfigs(configResult.config).get(launchName);
    if (!config) {
      throw new Error(`Launch '${launchName}' is not configured in paseo.json`);
    }
    const terminalManager = this.deps.terminalManager;
    if (!terminalManager) {
      throw new Error("Workspace launches are not available on this daemon");
    }
    const unavailableError = terminalManager.getUnavailableError?.();
    if (unavailableError) throw unavailableError;
    await this.cleanupPendingLaunchCreation(context.workspaceId);

    const closingLaunches = this.getClosingTerminals(context.workspaceId).filter(
      (terminal) => terminal.workspaceLaunch,
    );
    await Promise.all(
      closingLaunches.map((terminal) => terminalManager.killTerminalAndWait(terminal.id)),
    );
    const activeLaunchName = this.activeLaunches.get(context.workspaceId);
    const activeRuntime =
      activeLaunchName === undefined
        ? undefined
        : this.runtimes.get(context.workspaceId)?.get(activeLaunchName);
    if (activeLaunchName === launchName && activeRuntime?.lifecycle === "running") {
      return this.toPayload(context, launchName);
    }
    // Worker ownership survives daemon restarts, including for services that
    // have not bound their port yet and have no script runtime record.
    const workspaceTerminals = await this.getWorkspaceTerminals(context.workspaceId);
    const suppressedServiceNames = this.getSuppressedServiceNames(
      context,
      configResult.config,
      launchName,
      workspaceTerminals,
    );
    const configuredServicePorts = await this.getConfiguredServicePorts(
      context,
      configResult.config,
      suppressedServiceNames,
    );
    await this.stopSupersededScript(context, launchName, workspaceTerminals);
    await releaseWorkspaceServicePorts(context.workspaceId, Array.from(suppressedServiceNames));
    const environment =
      this.deps.workspaceRuntimeEnvironment.get(context.workspaceId) ??
      (await this.deps.workspaceRuntimeEnvironment.ensure({
        workspaceId: context.workspaceId,
        cwd: context.workspaceDirectory,
        branchName: context.branchName,
        prepareCommand,
        allocation:
          getWorkspaceServicePortAllocation(configResult.config?.worktree) ??
          (await this.deps.getGlobalServicePorts?.()),
        excludedPorts: () => {
          const ports = new Set(configuredServicePorts);
          for (const port of getAllReservedWorkspaceServicePorts()) {
            ports.add(port);
          }
          return ports;
        },
      }));
    const preparedLaunch: PreparedWorkspaceLaunch = {
      caller,
      launchName,
      command: config.command,
      invocation: buildStringCommandShellInvocation({ command: config.command }),
      environment,
      context,
    };
    const supersededLaunch =
      activeRuntime?.lifecycle === "running"
        ? {
            caller,
            launchName: activeRuntime.launchName,
            command: activeRuntime.command,
            invocation: buildStringCommandShellInvocation({ command: activeRuntime.command }),
            environment: activeRuntime.environment,
            context: activeRuntime.context,
          }
        : null;

    return await this.switchPreparedLaunch(preparedLaunch, supersededLaunch, activeRuntime);
  }

  private async switchPreparedLaunch(
    prepared: PreparedWorkspaceLaunch,
    superseded: PreparedWorkspaceLaunch | null,
    activeRuntime: WorkspaceLaunchRuntime | null | undefined,
  ): Promise<WorkspaceLaunchPayload> {
    if (activeRuntime?.lifecycle === "running") {
      await this.stopRuntime(activeRuntime);
    }

    try {
      return await this.startPreparedLaunch(prepared);
    } catch (error) {
      await this.cleanupPendingLaunchCreation(prepared.context.workspaceId);
      if (!superseded) {
        throw error;
      }
      try {
        await this.startPreparedLaunch(superseded);
      } catch (restoreError) {
        await this.cleanupPendingLaunchCreation(prepared.context.workspaceId);
        throw new Error(
          `Failed to start launch '${prepared.launchName}' (${String(error)}) and restore launch '${superseded.launchName}'`,
          { cause: restoreError },
        );
      }
      throw error;
    }
  }

  private async startPreparedLaunch(
    prepared: PreparedWorkspaceLaunch,
  ): Promise<WorkspaceLaunchPayload> {
    const { context, launchName, command, invocation, environment } = prepared;
    const terminalManager = this.deps.terminalManager;
    if (!terminalManager) {
      throw new Error("Workspace launches are not available on this daemon");
    }
    const previousRuntime = this.runtimes.get(context.workspaceId)?.get(launchName);
    // A rejected IPC request can still have created a live terminal. Keep its
    // identity until creation or compensating cleanup is confirmed.
    const terminalId = randomUUID();
    this.pendingLaunchCreations.set(context.workspaceId, terminalId);
    const terminal = await terminalManager.createTerminal({
      origin: { source: "client", caller: prepared.caller },
      id: terminalId,
      cwd: context.workspaceDirectory,
      workspaceId: context.workspaceId,
      name: `launch:${launchName}`,
      title: `launch:${launchName}`,
      command: invocation.shell,
      args: invocation.args,
      // Non-interactive Bash must not source an inherited BASH_ENV startup script.
      env: { ...environment.env, PASEO_LAUNCH_NAME: launchName, BASH_ENV: "" },
      retainOnExit: true,
      workspaceLaunch: {
        launchName,
        command,
        portBase: environment.portBase,
        portCount: environment.portCount,
      },
      workspacePortBlock: { portBase: environment.portBase, portCount: environment.portCount },
    });
    this.pendingLaunchCreations.delete(context.workspaceId);
    const runtime: WorkspaceLaunchRuntime = {
      launchName,
      command,
      lifecycle: "running",
      terminalId: terminal.id,
      exitCode: null,
      environment,
      context,
      endpoints: new Map(),
      stopListener: null,
      monitor: null,
      scanInFlight: false,
    };
    const workspaceRuntimes = this.runtimes.get(context.workspaceId) ?? new Map();
    workspaceRuntimes.set(launchName, runtime);
    this.runtimes.set(context.workspaceId, workspaceRuntimes);
    this.activeLaunches.set(context.workspaceId, launchName);
    this.listenForRuntimeExit(runtime, terminal);
    if (previousRuntime?.lifecycle === "stopped" && previousRuntime.terminalId) {
      terminalManager.killTerminal(previousRuntime.terminalId);
    }

    try {
      if (this.isCurrentRunningRuntime(runtime)) {
        this.startEndpointMonitor(runtime);
        void this.scanEndpoints(runtime);
      }
      await this.emitWorkspaceUpdate(context.workspaceId);
      return this.toPayload(context, launchName);
    } catch (error) {
      this.markStopped(runtime, null);
      await this.emitWorkspaceUpdate(context.workspaceId);
      throw error;
    }
  }

  async stop(context: WorkspaceLaunchContext, launchName: string): Promise<WorkspaceLaunchPayload> {
    return await this.runExclusive(context.workspaceId, () =>
      this.stopInternal(context, launchName),
    );
  }

  private async stopInternal(
    context: WorkspaceLaunchContext,
    launchName: string,
  ): Promise<WorkspaceLaunchPayload> {
    const runtime = this.runtimes.get(context.workspaceId)?.get(launchName);
    if (!runtime || runtime.lifecycle !== "running") {
      throw new Error(`Launch '${launchName}' is not running`);
    }
    await this.stopRuntime(runtime);
    await this.emitWorkspaceUpdate(context.workspaceId);
    return this.toPayload(context, launchName);
  }

  async disposeWorkspace(workspaceId: string): Promise<void> {
    await this.runExclusive(workspaceId, async () => {
      await this.disposeWorkspaceInternal(workspaceId);
    });
  }

  async runWorkspaceOperation<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
    return await this.runExclusive(workspaceId, operation);
  }

  updateWorkspaceBranch(workspaceId: string, branchName: string | null): void {
    const runtimes = this.runtimes.get(workspaceId);
    if (!runtimes) return;
    for (const runtime of runtimes.values()) {
      runtime.context = { ...runtime.context, branchName };
      if (runtime.lifecycle === "running") {
        void this.scanEndpoints(runtime);
      }
    }
  }

  private getClosingTerminals(workspaceId: string): readonly TerminalSession[] {
    const closing = this.deps.terminalManager?.getClosingTerminals?.() ?? [];
    return closing.filter((terminal) => terminal.workspaceId === workspaceId);
  }

  private ownsPorts(terminal: TerminalSession): boolean {
    return (
      Boolean(terminal.workspacePortBlock || terminal.workspaceLaunch) ||
      terminal.workspaceServicePort !== undefined
    );
  }

  private async cleanupPendingLaunchCreation(workspaceId: string): Promise<void> {
    const terminalId = this.pendingLaunchCreations.get(workspaceId);
    if (!terminalId) return;
    const terminalManager = this.deps.terminalManager;
    if (!terminalManager)
      throw new Error("Cannot confirm launch cleanup without a terminal worker");
    try {
      await terminalManager.killTerminalAndWait(terminalId);
    } catch (error) {
      // An empty pool has already confirmed that the owning worker is gone.
      if (!(error instanceof NoTerminalWorkerAvailableError)) {
        throw new Error("Cannot confirm launch cleanup; retry before starting another launch", {
          cause: error,
        });
      }
    }
    this.pendingLaunchCreations.delete(workspaceId);
  }

  private async getWorkspaceTerminals(workspaceId: string): Promise<TerminalSession[]> {
    const terminalManager = this.deps.terminalManager;
    if (!terminalManager) return [];
    const lists = await Promise.all(
      terminalManager
        .listDirectories()
        .map((directory) => terminalManager.getTerminals(directory, { workspaceId })),
    );
    const closing = this.getClosingTerminals(workspaceId);
    return [...lists.flat(), ...closing].filter((terminal) => terminal.workspaceId === workspaceId);
  }

  private async disposeWorkspaceInternal(workspaceId: string): Promise<void> {
    await this.cleanupPendingLaunchCreation(workspaceId);
    const runtimes = this.runtimes.get(workspaceId);
    const terminalManager = this.deps.terminalManager;
    const unavailableError = terminalManager?.getUnavailableError?.();
    if (unavailableError) {
      const hasManagedState =
        Boolean(runtimes?.size) || this.deps.workspaceRuntimeEnvironment.get(workspaceId) !== null;
      if (hasManagedState) throw unavailableError;
      return;
    }
    if (terminalManager) {
      const terminalIds = new Set<string>();
      for (const runtime of runtimes?.values() ?? []) {
        // Cached IDs survive confirmed worker death; only close terminals
        // still owned by a worker. Hidden closing owners are collected below.
        if (runtime.terminalId && terminalManager.getTerminal(runtime.terminalId)) {
          terminalIds.add(runtime.terminalId);
        }
      }
      for (const terminal of await this.getWorkspaceTerminals(workspaceId)) {
        if (this.ownsPorts(terminal)) {
          terminalIds.add(terminal.id);
        }
      }
      // A persistent script shell also owns its block. Wait for worker-side
      // removal of every owner before another workspace can lease these ports.
      await Promise.all(
        Array.from(terminalIds, (terminalId) => terminalManager.killTerminalAndWait(terminalId)),
      );
    }
    for (const runtime of runtimes?.values() ?? []) {
      this.markStopped(runtime, runtime.exitCode);
    }
    this.runtimes.delete(workspaceId);
    this.activeLaunches.delete(workspaceId);
    this.deps.workspaceRuntimeEnvironment.release(workspaceId);
    releaseWorkspaceServicePortPlan(workspaceId);
  }

  private recoverServiceTerminal(terminal: TerminalSession): void {
    const { scriptRuntimeStore, closeScriptTunnel, emitScriptStatus, logger } = this.deps;
    const { workspaceId, workspaceScriptName: scriptName, workspaceServicePort: port } = terminal;
    if (
      this.detached ||
      !scriptRuntimeStore ||
      scriptName === undefined ||
      port === undefined ||
      terminal.getExitInfo()
    ) {
      return;
    }
    const key = { workspaceId, scriptName };
    if (scriptRuntimeStore.isRunning(key)) return;

    scriptRuntimeStore.set({
      ...key,
      type: "service",
      lifecycle: "running",
      terminalId: terminal.id,
      exitCode: null,
      port,
    });
    const unsubscribe = terminal.onExit(({ exitCode }) => {
      this.recoveredServiceExitSubscriptions.delete(unsubscribe);
      unsubscribe();
      const current = scriptRuntimeStore.get(key);
      if (this.detached || current?.terminalId !== terminal.id || current.lifecycle !== "running") {
        return;
      }
      scriptRuntimeStore.set({ ...current, lifecycle: "stopped", exitCode, port: null });
      void closeScriptTunnel?.(workspaceId, scriptName).catch((error) => {
        logger.warn({ err: error, ...key }, "Failed to close recovered service tunnel");
      });
      void emitScriptStatus?.(workspaceId).catch((error) => {
        logger.warn({ err: error, ...key }, "Failed to emit recovered service status");
      });
    });
    this.recoveredServiceExitSubscriptions.add(unsubscribe);
  }

  private recoverTerminal(context: WorkspaceLaunchContext, terminal: TerminalSession): void {
    const metadata = terminal.workspaceLaunch!;
    const environment = this.deps.workspaceRuntimeEnvironment.get(context.workspaceId)!;
    const workspaceRuntimes = this.runtimes.get(context.workspaceId) ?? new Map();
    this.runtimes.set(context.workspaceId, workspaceRuntimes);
    const exitInfo = terminal.getExitInfo();
    const runtime: WorkspaceLaunchRuntime = {
      launchName: metadata.launchName,
      command: metadata.command,
      lifecycle: exitInfo ? "stopped" : "running",
      terminalId: terminal.id,
      exitCode: exitInfo?.exitCode ?? null,
      environment,
      context,
      endpoints: new Map(),
      stopListener: null,
      monitor: null,
      scanInFlight: false,
    };
    workspaceRuntimes.set(metadata.launchName, runtime);
    if (runtime.lifecycle === "running") {
      this.activeLaunches.set(context.workspaceId, metadata.launchName);
      this.listenForRuntimeExit(runtime, terminal);
      this.startEndpointMonitor(runtime);
      void this.scanEndpoints(runtime);
    }
  }

  private listenForRuntimeExit(runtime: WorkspaceLaunchRuntime, terminal: TerminalSession): void {
    if (this.detached) return;
    let unsubscribeExit: (() => void) | null = null;
    runtime.stopListener = () => {
      unsubscribeExit?.();
      unsubscribeExit = null;
    };
    unsubscribeExit = terminal.onExit((info) => {
      this.markStopped(runtime, info.exitCode);
      void this.emitWorkspaceUpdate(runtime.context.workspaceId);
    });
  }

  private async runExclusive<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.operationChains.get(workspaceId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    this.operationChains.set(workspaceId, current);
    try {
      return await current;
    } finally {
      if (this.operationChains.get(workspaceId) === current) {
        this.operationChains.delete(workspaceId);
      }
    }
  }

  private async stopRuntime(runtime: WorkspaceLaunchRuntime): Promise<void> {
    const terminalId = runtime.terminalId;
    const terminalManager = this.deps.terminalManager;
    if (terminalId && terminalManager) {
      const visible = terminalManager.getTerminal(terminalId);
      const closing = this.getClosingTerminals(runtime.context.workspaceId).find(
        (entry) => entry.id === terminalId,
      );
      if (visible || closing) {
        await terminalManager.killTerminalAndWait(terminalId, { preserveSession: !closing });
      }
    }
    if (runtime.lifecycle === "running") {
      this.markStopped(runtime, null);
    }
  }

  private markStopped(runtime: WorkspaceLaunchRuntime, exitCode: number | null): void {
    if (runtime.lifecycle === "stopped") {
      return;
    }
    runtime.lifecycle = "stopped";
    runtime.exitCode = exitCode;
    runtime.stopListener?.();
    runtime.stopListener = null;
    if (runtime.monitor) {
      clearInterval(runtime.monitor);
      runtime.monitor = null;
    }
    runtime.endpoints.clear();
    if (this.activeLaunches.get(runtime.context.workspaceId) === runtime.launchName) {
      this.activeLaunches.delete(runtime.context.workspaceId);
    }
  }

  private startEndpointMonitor(runtime: WorkspaceLaunchRuntime): void {
    if (this.detached) return;
    const monitor = setInterval(() => {
      void this.scanEndpoints(runtime);
    }, LAUNCH_ENDPOINT_SCAN_INTERVAL_MS);
    monitor.unref?.();
    runtime.monitor = monitor;
  }

  private async scanEndpoints(runtime: WorkspaceLaunchRuntime): Promise<void> {
    if (!this.isCurrentRunningRuntime(runtime) || runtime.scanInFlight) {
      return;
    }
    runtime.scanInFlight = true;
    try {
      const ports = Array.from(
        { length: runtime.environment.portCount },
        (_, offset) => runtime.environment.portBase + offset,
      );
      const listeningPortCandidates = await Promise.all(
        ports.map((port) => this.probeEndpoint(runtime, port, "tcp")),
      );
      const listeningPorts = new Set(
        listeningPortCandidates.filter((port): port is number => port !== null),
      );
      const httpPorts = new Set(
        (
          await Promise.all(
            Array.from(listeningPorts, (port) => this.probeEndpoint(runtime, port, "http")),
          )
        ).filter((port): port is number => port !== null),
      );
      if (!this.isCurrentRunningRuntime(runtime)) {
        return;
      }
      let changed = false;

      for (const port of listeningPorts) {
        const protocol = httpPorts.has(port) ? "http" : "tcp";
        const existing = runtime.endpoints.get(port);
        if (existing?.protocol === protocol) {
          continue;
        }

        if (protocol === "tcp") {
          runtime.endpoints.set(port, {
            protocol,
            httpRetry: {
              delayMs: HTTP_RETRY_INITIAL_MS,
              retryAt: this.now() + HTTP_RETRY_INITIAL_MS,
            },
          });
          changed = true;
          continue;
        }

        runtime.endpoints.set(port, { protocol });
        changed = true;
      }

      for (const port of runtime.endpoints.keys()) {
        if (listeningPorts.has(port)) {
          continue;
        }
        runtime.endpoints.delete(port);
        changed = true;
      }

      if (changed) {
        await this.emitWorkspaceUpdate(runtime.context.workspaceId);
      }
    } finally {
      runtime.scanInFlight = false;
    }
  }

  private probeEndpoint(
    runtime: WorkspaceLaunchRuntime,
    port: number,
    protocol: "tcp" | "http",
  ): Promise<number | null> {
    // Share the descriptor budget across every workspace and both probe stages.
    return this.endpointProbeLimit(async () => {
      if (!this.isCurrentRunningRuntime(runtime)) return null;
      const reachable =
        protocol === "tcp"
          ? await this.endpointProbe.probeTcp(port)
          : await this.probeHttpEndpoint(runtime, port);
      return reachable ? port : null;
    });
  }

  private async probeHttpEndpoint(runtime: WorkspaceLaunchRuntime, port: number): Promise<boolean> {
    const existing = runtime.endpoints.get(port);
    // Classification lasts until the TCP listener disappears. The proxy health
    // monitor tracks transient HTTP failures without withdrawing its URL.
    if (existing?.protocol === "http") return true;
    const retry = existing?.httpRetry;
    // A bound socket may be an HTTP server still starting. Retry classification,
    // but back off so raw TCP services do not receive malformed HTTP every scan.
    if (retry && this.now() < retry.retryAt) return false;
    const isHttp = await this.endpointProbe.probeHttp(port);
    if (!isHttp && retry) {
      retry.delayMs = Math.min(retry.delayMs * 2, HTTP_RETRY_MAX_MS);
      retry.retryAt = this.now() + retry.delayMs;
    }
    return isHttp;
  }

  private isCurrentRunningRuntime(runtime: WorkspaceLaunchRuntime): boolean {
    return (
      !this.detached &&
      runtime.lifecycle === "running" &&
      this.runtimes.get(runtime.context.workspaceId)?.get(runtime.launchName) === runtime
    );
  }

  private toPayload(context: WorkspaceLaunchContext, launchName: string): WorkspaceLaunchPayload {
    const runtime = this.getRuntime(context.workspaceId, launchName);
    const environment = this.getRuntimeEnvironment(context.workspaceId, runtime);
    return {
      launchName,
      lifecycle: runtime ? runtime.lifecycle : "stopped",
      active: this.isActiveLaunch(context.workspaceId, launchName, runtime),
      portBase: environment?.portBase ?? null,
      portEnd: environment?.portEnd ?? null,
      portCount: environment?.portCount ?? null,
      composeProjectName: environment?.composeProjectName ?? null,
      endpoints: this.getEndpointPayloads(runtime),
      exitCode: runtime ? runtime.exitCode : null,
      terminalId: runtime ? runtime.terminalId : null,
    };
  }

  private getRuntime(workspaceId: string, launchName: string): WorkspaceLaunchRuntime | null {
    return this.runtimes.get(workspaceId)?.get(launchName) ?? null;
  }

  private getRuntimeEnvironment(
    workspaceId: string,
    runtime: WorkspaceLaunchRuntime | null,
  ): WorkspaceRuntimeEnvironment | null {
    return runtime?.environment ?? this.deps.workspaceRuntimeEnvironment.get(workspaceId);
  }

  private getConfigDirectory(context: WorkspaceLaunchContext): string {
    return context.projectConfigDirectory ?? context.workspaceDirectory;
  }

  private async getConfiguredServicePorts(
    context: WorkspaceLaunchContext,
    projectConfig: PaseoConfig | null,
    suppressedServiceNames: ReadonlySet<string>,
  ): Promise<Set<number>> {
    const ports = getExplicitWorkspaceServicePorts(projectConfig, suppressedServiceNames);
    if (this.getConfigDirectory(context) === context.workspaceDirectory) {
      return ports;
    }

    const workspaceConfig = await this.deps.projectConfigStore.read(context.workspaceDirectory);
    if (!workspaceConfig.ok) {
      throw paseoConfigParseError(workspaceConfig);
    }
    for (const port of getExplicitWorkspaceServicePorts(
      workspaceConfig.config,
      suppressedServiceNames,
    )) {
      ports.add(port);
    }
    return ports;
  }

  private getSuppressedServiceNames(
    context: Pick<WorkspaceLaunchContext, "workspaceId">,
    projectConfig: PaseoConfig | null,
    activeLaunchName: string | null,
    workspaceTerminals: readonly TerminalSession[],
  ): Set<string> {
    const launchNames = new Set(getWorkspaceLaunchConfigs(projectConfig).keys());
    const workerOwnedScriptNames = new Set(
      workspaceTerminals.map(
        (terminal) =>
          terminal.workspaceScriptName ??
          (terminal.mayBeUnstampedWorkspaceScript ? terminal.name : undefined),
      ),
    );

    return new Set(
      Array.from(launchNames).filter(
        (name) =>
          name === activeLaunchName ||
          (!workerOwnedScriptNames.has(name) &&
            this.deps.scriptRuntimeStore?.get({
              workspaceId: context.workspaceId,
              scriptName: name,
            })?.lifecycle !== "running"),
      ),
    );
  }

  private async stopSupersededScript(
    context: WorkspaceLaunchContext,
    launchName: string,
    workspaceTerminals: readonly TerminalSession[],
  ): Promise<void> {
    const runtimeStore = this.deps.scriptRuntimeStore;
    const runtime = runtimeStore?.get({ workspaceId: context.workspaceId, scriptName: launchName });
    const terminalManager = this.deps.terminalManager;
    const terminalIds = new Set<string>();
    if (terminalManager) {
      if (
        workspaceTerminals.some(
          (terminal) =>
            terminal.mayBeUnstampedWorkspaceScript &&
            !terminal.workspaceScriptName &&
            terminal.name === launchName &&
            !(runtime?.lifecycle === "running" && terminal.id === runtime.terminalId),
        )
      ) {
        throw new Error(
          `Close the existing terminal named '${launchName}' before starting this launch; its worker cannot identify scripts`,
        );
      }
      if (runtime?.lifecycle === "running" && terminalManager.getTerminal(runtime.terminalId)) {
        terminalIds.add(runtime.terminalId);
      }
      for (const terminal of workspaceTerminals) {
        if (terminal.workspaceScriptName === launchName) {
          terminalIds.add(terminal.id);
        }
      }
      await Promise.all(
        Array.from(terminalIds, (terminalId) => terminalManager.killTerminalAndWait(terminalId)),
      );
    }
    if (runtime?.lifecycle === "running") {
      this.markSupersededScriptStopped(runtime);
    }
    if (terminalIds.size > 0) {
      await this.deps.closeScriptTunnel?.(context.workspaceId, launchName);
    }
    // Service plans also reserve configured peers that have never been started.
    await releaseWorkspaceServicePort(context.workspaceId, launchName);
  }

  private markSupersededScriptStopped(
    runtime: NonNullable<ReturnType<WorkspaceScriptRuntimeStore["get"]>>,
  ): void {
    this.deps.scriptRuntimeStore?.set({ ...runtime, lifecycle: "stopped", exitCode: null });
  }

  private isActiveLaunch(
    workspaceId: string,
    launchName: string,
    runtime: WorkspaceLaunchRuntime | null,
  ): boolean {
    return runtime?.lifecycle === "running" && this.activeLaunches.get(workspaceId) === launchName;
  }

  private getEndpointPayloads(
    runtime: WorkspaceLaunchRuntime | null,
  ): WorkspaceLaunchEndpointPayload[] {
    if (!runtime) {
      return [];
    }
    return Array.from(runtime.endpoints.entries())
      .sort(([left], [right]) => left - right)
      .map(([port, endpoint]) => this.toEndpointPayload(runtime, port, endpoint));
  }

  private toEndpointPayload(
    runtime: WorkspaceLaunchRuntime,
    port: number,
    endpoint: LaunchEndpointRuntime,
  ): WorkspaceLaunchEndpointPayload {
    return {
      id: `${runtime.launchName}:p${port - runtime.environment.portBase}`,
      port,
      hostname: "127.0.0.1",
      protocol: endpoint.protocol,
      localProxyUrl: null,
      publicProxyUrl: null,
      proxyUrl: null,
      health: null,
    };
  }

  private async readLaunchConfigNames(workspaceDirectory: string): Promise<string[] | null> {
    const configResult = await this.deps.projectConfigStore.read(workspaceDirectory);
    if (!configResult.ok) {
      this.deps.logger.warn(
        { err: configResult.error, configPath: configResult.configPath },
        "Failed to read workspace launch configuration",
      );
      return null;
    }
    return Array.from(getWorkspaceLaunchConfigs(configResult.config).keys());
  }

  private async emitWorkspaceUpdate(workspaceId: string): Promise<void> {
    try {
      await this.deps.emitWorkspaceUpdates?.([workspaceId]);
    } catch (error) {
      this.deps.logger.warn({ err: error, workspaceId }, "Failed to emit workspace launch update");
    }
  }
}

async function probeHttp(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      request.destroy();
      resolve(result);
    };
    const request = requestLocalService(
      {
        port,
        method: "HEAD",
        path: "/",
        timeout: LAUNCH_ENDPOINT_PROBE_TIMEOUT_MS,
        agent: false,
      },
      (response) => {
        response.resume();
        finish(true);
      },
    );
    request.once("timeout", () => {
      request.destroy();
      finish(false);
    });
    request.once("error", () => finish(false));
    request.end();
  });
}

async function probeTcp(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    let settled = false;
    const socket = connectToLocalService(port);
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.setTimeout(LAUNCH_ENDPOINT_PROBE_TIMEOUT_MS);
  });
}
