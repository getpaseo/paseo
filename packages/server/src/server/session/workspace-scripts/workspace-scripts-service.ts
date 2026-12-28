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
import { getWorkspaceLaunchConfigs, paseoConfigParseError } from "../../../utils/worktree.js";
import type { PaseoServicePortAllocation } from "@getpaseo/protocol/paseo-config-schema";
import { commandRunHook } from "../../command-run-hook.js";
import type { PluginLifecycle } from "../../plugins/lifecycle/index.js";
import type { DaemonCaller } from "../../authorization/index.js";
import type { WorkspaceRuntimeEnvironmentService } from "../../workspace-runtime-environment.js";

type WorkspaceScriptsPayload = WorkspaceDescriptorPayload["scripts"];

interface WorkspaceScriptsProjectionInput {
  workspace: PersistedWorkspaceRecord;
  suppressedScriptNames: ReadonlySet<string>;
}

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
  projectRegistry: { get(id: string): Promise<PersistedProjectRecord | null> };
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
  workspaceRuntimeEnvironment?: Pick<WorkspaceRuntimeEnvironmentService, "ensure"> | null;
  logger: pino.Logger;
  emit: (message: SessionOutboundMessage) => void;
  // Script status is daemon state, so it reaches every client, not only the requester.
  publishStatusUpdate: (message: ScriptStatusUpdateMessage) => void;
  spawnWorkspaceScript: (options: SpawnWorkspaceScriptOptions) => Promise<WorktreeScriptResult>;
  runWorkspaceOperation?: <T>(workspaceId: string, operation: () => Promise<T>) => Promise<T>;
  assertAutomationAllowed: (workspaceId: string) => Promise<void>;
}): WorkspaceScriptsService {
  const {
    scriptRuntimeStore,
    terminalManager,
    tunnelManager,
    projectRegistry,
    projectConfigStore,
    workspaceRegistry,
    workspaceRuntimeStore,
    getDaemonTcpHost,
    resolveScriptHealth,
    getGlobalServicePorts,
    lifecycle,
    workspaceRuntimeEnvironment,
    logger,
    emit,
    publishStatusUpdate,
    spawnWorkspaceScript,
    runWorkspaceOperation = (_workspaceId, operation) => operation(),
    assertAutomationAllowed,
  } = deps;

  function resolveCurrentBranch(workspace: PersistedWorkspaceRecord): string | null {
    const snapshot = workspaceRuntimeStore.get(workspace.cwd);
    return snapshot?.git.currentBranch ?? workspace.branch ?? null;
  }

  async function getWorkspaceProject(workspace: PersistedWorkspaceRecord) {
    return workspace.projectId ? projectRegistry.get(workspace.projectId) : null;
  }

  async function buildSnapshot(
    workspace: PersistedWorkspaceRecord,
    project?: PersistedProjectRecord | null,
  ): Promise<WorkspaceScriptsPayload> {
    if (!scriptRuntimeStore) {
      return [];
    }
    project ??= await getWorkspaceProject(workspace);
    return projectScripts({
      workspace,
      suppressedScriptNames: await getProjectLaunchNames(workspace, project),
    });
  }

  async function projectScripts({
    workspace,
    suppressedScriptNames,
  }: WorkspaceScriptsProjectionInput): Promise<WorkspaceScriptsPayload> {
    if (!scriptRuntimeStore) return [];
    return buildWorkspaceScriptPayloads({
      workspaceId: workspace.workspaceId,
      paseoConfig: await readPaseoConfigForProjection({
        workspaceDirectory: workspace.cwd,
        logger,
        projectConfigStore,
      }),
      suppressedScriptNames,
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
    return await runWorkspaceOperation(input.workspaceId, async () => {
      const available = requireAvailable();
      const globalServicePorts = await getGlobalServicePorts();
      const workspace = await getWorkspace(input.workspaceId);
      await assertAutomationAllowed(workspace.workspaceId);
      const project = await getWorkspaceProject(workspace);
      const projectConfig = await projectConfigStore.read(project?.rootPath ?? workspace.cwd);
      if (!projectConfig.ok) throw paseoConfigParseError(projectConfig);
      const launchConfigs = getWorkspaceLaunchConfigs(projectConfig.config);
      const suppressedScriptNames = await includeLiveLaunchNames(
        workspace,
        new Set(launchConfigs.keys()),
      );
      if (suppressedScriptNames.has(input.scriptName)) {
        const message = launchConfigs.has(input.scriptName)
          ? `Script '${input.scriptName}' is configured as a project launch; use 'paseo launch start ${input.scriptName}' instead`
          : `Script '${input.scriptName}' is still owned by a project launch; stop that launch and wait for cleanup before starting the legacy script`;
        throw new Error(message);
      }
      const result = await spawnWorkspaceScript({
        repoRoot: workspace.cwd,
        workspaceId: workspace.workspaceId,
        branchName: resolveCurrentBranch(workspace),
        scriptName: input.scriptName,
        suppressedScriptNames,
        daemonListenHost: getDaemonTcpHost?.() ?? null,
        tunnelManager,
        projectConfigStore,
        runtimeStore: available.runtimeStore,
        terminalManager: available.terminalManager,
        globalServicePorts,
        workspaceRuntimeEnvironment: workspaceRuntimeEnvironment ?? undefined,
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
      return { workspace, project, terminalId: result.terminalId };
    });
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
    const runtime = available.runtimeStore.get(input);
    if (!runtime || runtime.lifecycle !== "running") {
      throw new Error(`Script '${input.scriptName}' is not running`);
    }
    if (!available.terminalManager.getTerminal(runtime.terminalId)) {
      throw new Error(`Terminal for script '${input.scriptName}' is no longer available`);
    }

    await closeServiceTunnel(tunnelManager, input.workspaceId, input.scriptName);
    await available.terminalManager.killTerminalAndWait(runtime.terminalId);

    const project = await getWorkspaceProject(workspace);
    const suppressedScriptNames = await getProjectLaunchNames(workspace, project);
    suppressedScriptNames.delete(input.scriptName);
    const scripts = await projectScripts({ workspace, suppressedScriptNames });
    const script = scripts.find((entry) => entry.scriptName === input.scriptName);
    if (!script) {
      throw new Error(`Script '${input.scriptName}' did not produce a status record`);
    }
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

  async function getProjectLaunchNames(
    workspace: PersistedWorkspaceRecord,
    project: PersistedProjectRecord | null,
  ): Promise<Set<string>> {
    const configDirectory = project?.rootPath ?? workspace.cwd;
    const config = await readPaseoConfigForProjection({
      workspaceDirectory: configDirectory,
      logger,
      projectConfigStore,
    });
    const configuredNames = new Set(getWorkspaceLaunchConfigs(config).keys());
    return await includeLiveLaunchNames(workspace, configuredNames);
  }

  async function includeLiveLaunchNames(
    workspace: PersistedWorkspaceRecord,
    names: Set<string>,
  ): Promise<Set<string>> {
    if (!terminalManager || terminalManager.getUnavailableError?.()) return names;
    const terminals = await terminalManager.getTerminals(workspace.cwd, {
      workspaceId: workspace.workspaceId,
    });
    const running = terminals.filter((terminal) => terminal.getExitInfo() === null);
    const closing = terminalManager.getClosingTerminals?.() ?? [];
    // Config removal does not stop a launch. Keep its legacy name suppressed
    // until the worker has finished closing it, including after PTY exit.
    for (const terminal of [...running, ...closing]) {
      if (terminal.workspaceId === workspace.workspaceId && terminal.workspaceLaunch) {
        names.add(terminal.workspaceLaunch.launchName);
      }
    }
    return names;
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
