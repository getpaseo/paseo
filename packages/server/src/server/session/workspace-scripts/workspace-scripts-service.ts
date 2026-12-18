import { type WorkspaceRuntimeStore } from "../../workspace-runtime-store/index.js";
import type pino from "pino";
import type {
  ScriptStatusUpdateMessage,
  SessionOutboundMessage,
  StartWorkspaceScriptRequest,
  WorkspaceDescriptorPayload,
  WorkspaceScriptPayload,
} from "../../messages.js";
import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import type { WorkspaceScriptRuntimeStore } from "../../workspace-script-runtime-store.js";
import type { ScriptHealthState } from "../../script-health-monitor.js";
import type {
  PersistedProjectRecord,
  PersistedWorkspaceRecord,
  WorkspaceRegistry,
} from "../../workspace-registry.js";
import type {
  SpawnWorkspaceScriptOptions,
  WorktreeScriptResult,
} from "../../worktree-bootstrap.js";
import {
  buildWorkspaceScriptPayloads,
  readPaseoConfigForProjection,
} from "../../script-status-projection.js";
import type { ProjectConfigStore } from "../../../utils/paseo-config-file.js";
import { closeServiceTunnel, openServiceTunnel, type TunnelManager } from "../../tunnels/index.js";
import { deriveProjectSlug } from "../../workspace-git-metadata.js";
import type { PaseoServicePortAllocation } from "@getpaseo/protocol/paseo-config-schema";
import { commandRunHook } from "../../command-run-hook.js";
import type { PluginLifecycle } from "../../plugins/lifecycle/index.js";
import type { DaemonCaller } from "../../authorization/index.js";

type WorkspaceScriptsPayload = WorkspaceDescriptorPayload["scripts"];

/**
 * The configured scripts and services a workspace exposes: build the scripts
 * payload snapshot, publish a script_status_update to every client, and
 * launch/stop scripts.
 */
export interface WorkspaceScriptsService {
  buildSnapshot(
    workspace: PersistedWorkspaceRecord,
    project?: PersistedProjectRecord | null,
  ): Promise<WorkspaceScriptsPayload>;
  emitStatusUpdate(workspaceId: string, workspaceDirectory: string): Promise<void>;
  list(workspaceId: string): Promise<WorkspaceScriptPayload[]>;
  launch(input: LaunchWorkspaceScriptInput): Promise<WorkspaceScriptPayload>;
  stop(input: { workspaceId: string; scriptName: string }): Promise<WorkspaceScriptPayload>;
  start(request: StartWorkspaceScriptRequest, caller?: DaemonCaller): Promise<void>;
  /** Exposes a running service through a tunnel provider; the tunnel closes when the service stops. */
  openTunnel(input: OpenWorkspaceScriptTunnelInput): Promise<WorkspaceScriptPayload>;
  closeTunnel(input: { workspaceId: string; scriptName: string }): Promise<WorkspaceScriptPayload>;
}

export interface LaunchWorkspaceScriptInput {
  workspaceId: string;
  scriptName: string;
  /** Who starts the script; plugins see it in `command.run.before` for the port script. */
  caller?: DaemonCaller;
}

export interface OpenWorkspaceScriptTunnelInput {
  workspaceId: string;
  scriptName: string;
  providerId: string;
}

export function createWorkspaceScriptsService(deps: {
  scriptRuntimeStore: WorkspaceScriptRuntimeStore | null;
  terminalManager: TerminalManager | null;
  tunnelManager?: Pick<TunnelManager, "getExposure" | "expose" | "close"> | null;
  projectConfigStore: Pick<ProjectConfigStore, "readForProjection" | "read">;
  workspaceRegistry: Pick<WorkspaceRegistry, "get">;
  workspaceRuntimeStore: Pick<WorkspaceRuntimeStore, "get">;
  getDaemonTcpHost: (() => string | null) | null;
  resolveScriptHealth:
    | ((workspaceId: string, scriptName: string) => ScriptHealthState | null)
    | null;
  getGlobalServicePorts: () => Promise<PaseoServicePortAllocation | undefined>;
  /** Plugins' lifecycle, for `command.run.before` on service port scripts. */
  lifecycle: Pick<PluginLifecycle, "before"> | null;
  logger: pino.Logger;
  emit: (message: SessionOutboundMessage) => void;
  // Script status is daemon state, so it reaches every client, not only the requester.
  publishStatusUpdate: (message: ScriptStatusUpdateMessage) => void;
  spawnWorkspaceScript: (options: SpawnWorkspaceScriptOptions) => Promise<WorktreeScriptResult>;
  assertAutomationAllowed: (workspaceId: string) => Promise<void>;
}): WorkspaceScriptsService {
  const {
    scriptRuntimeStore,
    terminalManager,
    tunnelManager,
    projectConfigStore,
    workspaceRegistry,
    workspaceRuntimeStore,
    getDaemonTcpHost,
    resolveScriptHealth,
    getGlobalServicePorts,
    lifecycle,
    logger,
    emit,
    publishStatusUpdate,
    spawnWorkspaceScript,
    assertAutomationAllowed,
  } = deps;

  // One in-flight launch per (workspaceId, scriptName). The claim is taken
  // synchronously at launchProcess entry, before any await, so a concurrent
  // launch cannot race past the runtime check inside the spawner and create a
  // second terminal whose terminalId then overwrites the first in the store.
  // The map value settles when the launch finishes (success or failure) so a
  // stop that arrives mid-launch can wait for the registration and then kill
  // the terminal instead of leaving an orphan the store cannot reach.
  const launchingScripts = new Map<string, Promise<void>>();

  function launchKey(workspaceId: string, scriptName: string): string {
    return `${workspaceId}\0${scriptName}`;
  }

  function resolveCurrentBranch(workspace: PersistedWorkspaceRecord): string | null {
    const snapshot = workspaceRuntimeStore.get(workspace.cwd);
    return snapshot?.git.currentBranch ?? workspace.branch ?? null;
  }

  async function buildSnapshot(
    workspace: PersistedWorkspaceRecord,
    _project: PersistedProjectRecord | null = null,
  ): Promise<WorkspaceScriptsPayload> {
    if (!scriptRuntimeStore) {
      return [];
    }
    return buildWorkspaceScriptPayloads({
      workspaceId: workspace.workspaceId,
      paseoConfig: await readPaseoConfigForProjection({
        workspaceDirectory: workspace.cwd,
        logger,
        projectConfigStore,
      }),
      runtimeStore: scriptRuntimeStore,
      tunnelManager,
      resolveHealth: resolveScriptHealth
        ? (scriptName) => resolveScriptHealth(workspace.workspaceId, scriptName)
        : undefined,
    });
  }

  async function emitStatusUpdate(workspaceId: string, _workspaceDirectory: string): Promise<void> {
    try {
      const workspace = await workspaceRegistry.get(workspaceId);
      if (!workspace) return;
      publishStatusUpdate({
        type: "script_status_update",
        payload: { workspaceId, scripts: await buildSnapshot(workspace) },
      });
    } catch (error) {
      logger.warn({ err: error, workspaceId }, "Failed to project workspace script status");
    }
  }

  async function getWorkspace(workspaceId: string) {
    const workspace = await workspaceRegistry.get(workspaceId);
    if (!workspace) {
      throw new Error(`Workspace not found: ${workspaceId}`);
    }
    return workspace;
  }

  function requireAvailable(): {
    runtimeStore: WorkspaceScriptRuntimeStore;
    terminalManager: TerminalManager;
  } {
    if (!terminalManager || !scriptRuntimeStore) {
      throw new Error("Workspace scripts are not available on this daemon");
    }
    return { runtimeStore: scriptRuntimeStore, terminalManager };
  }

  async function list(workspaceId: string): Promise<WorkspaceScriptPayload[]> {
    requireAvailable();
    const workspace = await getWorkspace(workspaceId);
    return buildSnapshot(workspace);
  }

  async function launchProcess(input: LaunchWorkspaceScriptInput) {
    const key = launchKey(input.workspaceId, input.scriptName);
    if (launchingScripts.has(key)) {
      throw new Error(`Script '${input.scriptName}' is already running`);
    }
    let settleLaunch!: () => void;
    const launchSettled = new Promise<void>((resolve) => {
      settleLaunch = resolve;
    });
    launchingScripts.set(key, launchSettled);
    try {
      const available = requireAvailable();
      const globalServicePorts = await getGlobalServicePorts();
      const workspace = await getWorkspace(input.workspaceId);
      await assertAutomationAllowed(workspace.workspaceId);
      const result = await spawnWorkspaceScript({
        repoRoot: workspace.cwd,
        workspaceId: workspace.workspaceId,
        branchName: resolveCurrentBranch(workspace),
        scriptName: input.scriptName,
        daemonListenHost: getDaemonTcpHost?.() ?? null,
        runtimeStore: available.runtimeStore,
        terminalManager: available.terminalManager,
        tunnelManager,
        projectConfigStore,
        globalServicePorts,
        prepareCommand: commandRunHook(lifecycle, {
          workspaceId: workspace.workspaceId,
          cwd: workspace.cwd,
          purpose: "port",
          caller: input.caller,
        }),
        logger,
        onLifecycleChanged: () => {
          void emitStatusUpdate(workspace.workspaceId, workspace.cwd);
        },
      });
      return { workspace, terminalId: result.terminalId };
    } finally {
      launchingScripts.delete(key);
      settleLaunch();
    }
  }

  async function launch(input: LaunchWorkspaceScriptInput): Promise<WorkspaceScriptPayload> {
    const { workspace } = await launchProcess(input);
    const script = await buildScriptPayload(workspace, input.scriptName);
    void emitStatusUpdate(workspace.workspaceId, workspace.cwd);
    return script;
  }

  async function stop(input: {
    workspaceId: string;
    scriptName: string;
  }): Promise<WorkspaceScriptPayload> {
    const available = requireAvailable();
    const workspace = await getWorkspace(input.workspaceId);
    // A stop that lands while this script is still launching waits for the
    // launch to register its terminal, then kills it below. Without this the
    // runtime check would report "not running" and the launch would finish
    // afterwards as a process no stop had reached.
    const key = launchKey(input.workspaceId, input.scriptName);
    let pendingLaunch = launchingScripts.get(key);
    while (pendingLaunch) {
      await pendingLaunch;
      pendingLaunch = launchingScripts.get(key);
    }
    const runtime = available.runtimeStore.get(input);
    if (!runtime || runtime.lifecycle !== "running") {
      throw new Error(`Script '${input.scriptName}' is not running`);
    }
    if (!available.terminalManager.getTerminal(runtime.terminalId)) {
      throw new Error(`Terminal for script '${input.scriptName}' is no longer available`);
    }

    await closeServiceTunnel(tunnelManager, input.workspaceId, input.scriptName);
    await available.terminalManager.killTerminalAndWait(runtime.terminalId);

    const script = await buildScriptPayload(workspace, input.scriptName);
    void emitStatusUpdate(workspace.workspaceId, workspace.cwd);
    return script;
  }

  async function buildScriptPayload(
    workspace: PersistedWorkspaceRecord,
    scriptName: string,
  ): Promise<WorkspaceScriptPayload> {
    const script = (await buildSnapshot(workspace)).find(
      (entry) => entry.scriptName === scriptName,
    );
    if (!script) {
      throw new Error(`Script '${scriptName}' did not produce a status record`);
    }
    return script;
  }

  function requireTunnelManager(): Pick<TunnelManager, "expose" | "close"> {
    if (!tunnelManager) {
      throw new Error("Tunnel providers are not available on this daemon");
    }
    return tunnelManager;
  }

  async function openTunnel(
    input: OpenWorkspaceScriptTunnelInput,
  ): Promise<WorkspaceScriptPayload> {
    const available = requireAvailable();
    const tunnels = requireTunnelManager();
    const workspace = await getWorkspace(input.workspaceId);
    const runtime = available.runtimeStore.get(input);
    if (
      !runtime ||
      runtime.type !== "service" ||
      runtime.lifecycle !== "running" ||
      typeof runtime.port !== "number"
    ) {
      throw new Error(`Service '${input.scriptName}' is not running`);
    }
    const snapshot = workspaceRuntimeStore.get(workspace.cwd);
    await openServiceTunnel(tunnels, {
      workspaceId: workspace.workspaceId,
      scriptName: input.scriptName,
      providerId: input.providerId,
      port: runtime.port,
      branchName: resolveCurrentBranch(workspace),
      projectName: deriveProjectSlug(
        workspace.cwd,
        snapshot?.git.isGit ? snapshot.git.remoteUrl : null,
      ),
    });
    void emitStatusUpdate(workspace.workspaceId, workspace.cwd);
    return buildScriptPayload(workspace, input.scriptName);
  }

  async function closeTunnel(input: {
    workspaceId: string;
    scriptName: string;
  }): Promise<WorkspaceScriptPayload> {
    const tunnels = requireTunnelManager();
    const workspace = await getWorkspace(input.workspaceId);
    await closeServiceTunnel(tunnels, workspace.workspaceId, input.scriptName);
    void emitStatusUpdate(workspace.workspaceId, workspace.cwd);
    return buildScriptPayload(workspace, input.scriptName);
  }

  async function start(request: StartWorkspaceScriptRequest, caller?: DaemonCaller): Promise<void> {
    try {
      const { workspace, terminalId } = await launchProcess({ ...request, caller });
      void emitStatusUpdate(workspace.workspaceId, workspace.cwd);
      emit({
        type: "start_workspace_script_response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          terminalId,
          error: null,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to start workspace script";
      logger.error(
        { err: error, workspaceId: request.workspaceId, scriptName: request.scriptName },
        "Failed to start workspace script",
      );
      emit({
        type: "start_workspace_script_response",
        payload: {
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          scriptName: request.scriptName,
          terminalId: null,
          error: message,
        },
      });
    }
  }

  return {
    buildSnapshot,
    emitStatusUpdate,
    list,
    launch,
    stop,
    start,
    openTunnel,
    closeTunnel,
  };
}
