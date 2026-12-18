import type { Logger } from "pino";
import type {
  ScriptStatusUpdateMessage,
  SessionOutboundMessage,
  WorkspaceScriptPayload,
} from "@getpaseo/protocol/messages";
import type { PaseoConfig } from "@getpaseo/protocol/paseo-config-schema";
import type { ProjectConfigStore } from "../utils/paseo-config-file.js";
import { getScriptConfigs, getWorkspaceLaunchConfigs, isServiceScript } from "../utils/worktree.js";
import type { ScriptHealthEntry, ScriptHealthState } from "./script-health-monitor.js";
import {
  buildServiceTunnelExposureId,
  toWorkspaceScriptTunnel,
  type TunnelManager,
} from "./tunnels/index.js";
import type { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";

interface SessionEmitter {
  emit(message: SessionOutboundMessage): void;
}

interface BuildWorkspaceScriptPayloadsOptions {
  workspaceId: string;
  paseoConfig: PaseoConfig | null;
  runtimeStore: WorkspaceScriptRuntimeStore;
  tunnelManager?: Pick<TunnelManager, "getExposure"> | null;
  resolveHealth?: (scriptName: string) => ScriptHealthState | null;
  suppressedScriptNames?: ReadonlySet<string>;
}

export interface ReadPaseoConfigForProjectionOptions {
  workspaceDirectory: string;
  logger: Logger;
  projectConfigStore: Pick<ProjectConfigStore, "readForProjection">;
}

export async function readPaseoConfigForProjection(
  options: ReadPaseoConfigForProjectionOptions,
): Promise<PaseoConfig | null> {
  const { workspaceDirectory, logger, projectConfigStore } = options;
  const result = await projectConfigStore.readForProjection(workspaceDirectory);
  if (result.ok) {
    return result.config;
  }
  logger.warn(
    { configPath: result.configPath, workspaceDirectory, err: result.error },
    "Failed to parse paseo.json; treating workspace as having no scripts",
  );
  return null;
}

function toWireHealth(health: ScriptHealthState | null): WorkspaceScriptPayload["health"] {
  if (health === "pending" || health === null) {
    return null;
  }
  return health;
}

function sortPayloads(payloads: WorkspaceScriptPayload[]): WorkspaceScriptPayload[] {
  return payloads.sort((left, right) =>
    left.scriptName.localeCompare(right.scriptName, undefined, {
      numeric: true,
      sensitivity: "base",
    }),
  );
}

type RuntimeEntry = ReturnType<WorkspaceScriptRuntimeStore["listForWorkspace"]>[number];

interface BuildPayloadContext {
  workspaceId: string;
  tunnelManager?: Pick<TunnelManager, "getExposure"> | null;
  resolveHealth?: (scriptName: string) => ScriptHealthState | null;
}

function projectServiceTunnel(
  ctx: BuildPayloadContext,
  scriptName: string,
): {
  tunnel: NonNullable<WorkspaceScriptPayload["tunnel"]> | null;
  activeReadyTunnelUrl: string | null;
} {
  const exposure =
    ctx.tunnelManager?.getExposure(buildServiceTunnelExposureId(ctx.workspaceId, scriptName)) ??
    null;
  if (!exposure) {
    return { tunnel: null, activeReadyTunnelUrl: null };
  }
  return {
    tunnel: toWorkspaceScriptTunnel(exposure),
    activeReadyTunnelUrl: exposure.state === "ready" ? exposure.url : null,
  };
}

function buildConfiguredPlainScriptPayload(
  scriptName: string,
  runtimeEntry: RuntimeEntry | null,
): WorkspaceScriptPayload {
  return {
    scriptName,
    type: "script",
    hostname: scriptName,
    port: null,
    localProxyUrl: null,
    publicProxyUrl: null,
    proxyUrl: null,
    tunnel: null,
    lifecycle: runtimeEntry?.lifecycle ?? "stopped",
    health: null,
    exitCode: runtimeEntry?.exitCode ?? null,
    terminalId: runtimeEntry?.terminalId ?? null,
  };
}

function buildConfiguredScriptPayload(
  scriptName: string,
  config: ReturnType<typeof getScriptConfigs> extends Map<string, infer V> ? V : never,
  runtimeEntry: RuntimeEntry | null,
  ctx: BuildPayloadContext,
): WorkspaceScriptPayload {
  if (!isServiceScript(config)) {
    return buildConfiguredPlainScriptPayload(scriptName, runtimeEntry);
  }

  const lifecycle = runtimeEntry?.lifecycle ?? "stopped";
  const isRunning = lifecycle === "running";
  const configuredPort = config.port ?? null;
  const port = isRunning ? (runtimeEntry?.port ?? configuredPort) : configuredPort;
  const { tunnel, activeReadyTunnelUrl } = isRunning
    ? projectServiceTunnel(ctx, scriptName)
    : { tunnel: null, activeReadyTunnelUrl: null };

  return {
    scriptName,
    type: "service",
    hostname: scriptName,
    port,
    // COMPAT(serviceProxyRemoved): added in v0.19.0, remove after 2027-06-01.
    // Keep legacy proxy URL fields populated from active ready tunnels for older clients.
    localProxyUrl: null,
    publicProxyUrl: activeReadyTunnelUrl,
    proxyUrl: activeReadyTunnelUrl,
    tunnel,
    lifecycle,
    health: isRunning ? toWireHealth(ctx.resolveHealth?.(scriptName) ?? null) : null,
    exitCode: runtimeEntry?.exitCode ?? null,
    terminalId: runtimeEntry?.terminalId ?? null,
  };
}

function buildOrphanRuntimePayload(
  runtimeEntry: RuntimeEntry,
  ctx: BuildPayloadContext,
): WorkspaceScriptPayload {
  const isService = runtimeEntry.type === "service";
  const port = isService ? (runtimeEntry.port ?? null) : null;
  const { tunnel, activeReadyTunnelUrl } = isService
    ? projectServiceTunnel(ctx, runtimeEntry.scriptName)
    : { tunnel: null, activeReadyTunnelUrl: null };

  return {
    scriptName: runtimeEntry.scriptName,
    type: runtimeEntry.type,
    hostname: runtimeEntry.scriptName,
    port,
    // COMPAT(serviceProxyRemoved): added in v0.19.0, remove after 2027-06-01.
    localProxyUrl: null,
    publicProxyUrl: isService ? activeReadyTunnelUrl : null,
    proxyUrl: isService ? activeReadyTunnelUrl : null,
    tunnel: isService ? tunnel : null,
    lifecycle: runtimeEntry.lifecycle,
    health:
      isService && port !== null
        ? toWireHealth(ctx.resolveHealth?.(runtimeEntry.scriptName) ?? null)
        : null,
    exitCode: runtimeEntry.exitCode,
    terminalId: runtimeEntry.terminalId,
  };
}

export function buildWorkspaceScriptPayloads(
  options: BuildWorkspaceScriptPayloadsOptions,
): WorkspaceScriptPayload[] {
  const workspaceId = options.workspaceId;
  const scriptConfigs = getScriptConfigs(options.paseoConfig);
  for (const scriptName of options.suppressedScriptNames ?? []) {
    scriptConfigs.delete(scriptName);
  }
  const runtimeEntries = new Map(
    options.runtimeStore
      .listForWorkspace(workspaceId)
      .map((entry) => [entry.scriptName, entry] as const),
  );
  const ctx: BuildPayloadContext = {
    workspaceId,
    tunnelManager: options.tunnelManager,
    resolveHealth: options.resolveHealth,
  };

  const payloads: WorkspaceScriptPayload[] = [];

  for (const [scriptName, config] of scriptConfigs.entries()) {
    const runtimeEntry = runtimeEntries.get(scriptName) ?? null;
    payloads.push(buildConfiguredScriptPayload(scriptName, config, runtimeEntry, ctx));
  }

  for (const runtimeEntry of runtimeEntries.values()) {
    if (
      scriptConfigs.has(runtimeEntry.scriptName) ||
      options.suppressedScriptNames?.has(runtimeEntry.scriptName) ||
      runtimeEntry.lifecycle !== "running"
    ) {
      continue;
    }
    payloads.push(buildOrphanRuntimePayload(runtimeEntry, ctx));
  }

  return sortPayloads(payloads);
}

function buildScriptStatusUpdateMessage(params: {
  workspaceId: string;
  scripts: WorkspaceScriptPayload[];
}): ScriptStatusUpdateMessage {
  return {
    type: "script_status_update",
    payload: {
      workspaceId: params.workspaceId,
      scripts: params.scripts,
    },
  };
}

export function createScriptStatusEmitter({
  sessions,
  runtimeStore,
  projectConfigStore,
  tunnelManager,
  resolveWorkspaceConfig,
  emitWorkspaceSnapshot,
  resolveHealth,
  logger,
}: {
  sessions: () => SessionEmitter[];
  runtimeStore: WorkspaceScriptRuntimeStore;
  projectConfigStore: Pick<ProjectConfigStore, "readForProjection">;
  tunnelManager?: Pick<TunnelManager, "getExposure"> | null;
  resolveWorkspaceConfig: (
    workspaceId: string,
  ) =>
    | { workspaceDirectory: string; projectConfigDirectory?: string }
    | null
    | Promise<{ workspaceDirectory: string; projectConfigDirectory?: string } | null>;
  /** Refreshes launch endpoint state, which is carried by workspace descriptors. */
  emitWorkspaceSnapshot?: (workspaceId: string) => Promise<void>;
  resolveHealth?: (workspaceId: string, scriptName: string) => ScriptHealthState | null;
  logger: Logger;
}): (workspaceId: string, scripts?: ScriptHealthEntry[]) => Promise<void> {
  return async (workspaceId, scripts) => {
    try {
      const workspaceConfig = await resolveWorkspaceConfig(workspaceId);
      if (!workspaceConfig) {
        return;
      }

      const { workspaceDirectory } = workspaceConfig;
      const projectConfigDirectory =
        workspaceConfig.projectConfigDirectory ?? workspaceConfig.workspaceDirectory;
      const projectConfig = await readPaseoConfigForProjection({
        workspaceDirectory: projectConfigDirectory,
        logger,
        projectConfigStore,
      });
      const suppressedScriptNames = new Set(getWorkspaceLaunchConfigs(projectConfig).keys());

      const scriptHealthByName = scripts
        ? new Map(scripts.map((script) => [script.scriptName, script.health] as const))
        : null;

      const projected = buildWorkspaceScriptPayloads({
        workspaceId,
        paseoConfig: await readPaseoConfigForProjection({
          workspaceDirectory,
          logger,
          projectConfigStore,
        }),
        suppressedScriptNames,
        runtimeStore,
        tunnelManager,
        resolveHealth: (scriptName) =>
          scriptHealthByName
            ? (scriptHealthByName.get(scriptName) ?? null)
            : (resolveHealth?.(workspaceId, scriptName) ?? null),
      });

      const message = buildScriptStatusUpdateMessage({
        workspaceId,
        scripts: projected,
      });

      for (const session of sessions()) {
        session.emit(message);
      }

      try {
        await emitWorkspaceSnapshot?.(workspaceId);
      } catch (error) {
        logger.warn(
          { err: error, workspaceId },
          "Failed to emit workspace update after script health changed",
        );
      }
    } catch (error) {
      logger.warn({ err: error, workspaceId }, "Failed to project workspace script status");
    }
  };
}
