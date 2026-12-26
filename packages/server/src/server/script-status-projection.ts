import type { Logger } from "pino";
import type {
  ScriptStatusUpdateMessage,
  SessionOutboundMessage,
  WorkspaceScriptPayload,
} from "@getpaseo/protocol/messages";
import type { PaseoConfig } from "@getpaseo/protocol/paseo-config-schema";
import type { ProjectConfigStore } from "../utils/paseo-config-file.js";
import { getScriptConfigs, isServiceScript } from "../utils/worktree.js";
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

const SCRIPT_NAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

function compareScriptPayloads(
  left: WorkspaceScriptPayload,
  right: WorkspaceScriptPayload,
): number {
  const leftName = left.scriptName;
  const rightName = right.scriptName;
  if (leftName === rightName) {
    return 0;
  }
  return SCRIPT_NAME_COLLATOR.compare(leftName, rightName);
}

function sortPayloads(payloads: WorkspaceScriptPayload[]): WorkspaceScriptPayload[] {
  if (payloads.length <= 1) {
    return payloads;
  }
  return payloads.sort(compareScriptPayloads);
}

type RuntimeEntry = ReturnType<WorkspaceScriptRuntimeStore["listForWorkspace"]>[number];

interface BuildPayloadContext {
  workspaceId: string;
  tunnelManager?: Pick<TunnelManager, "getExposure"> | null;
  resolveHealth?: (scriptName: string) => ScriptHealthState | null;
}

const EMPTY_TUNNEL_PROJECTION: {
  tunnel: NonNullable<WorkspaceScriptPayload["tunnel"]> | null;
  activeReadyTunnelUrl: string | null;
} = {
  tunnel: null,
  activeReadyTunnelUrl: null,
};

function projectServiceTunnel(
  ctx: BuildPayloadContext,
  scriptName: string,
): {
  tunnel: NonNullable<WorkspaceScriptPayload["tunnel"]> | null;
  activeReadyTunnelUrl: string | null;
} {
  const tunnelManager = ctx.tunnelManager;
  if (!tunnelManager) {
    return EMPTY_TUNNEL_PROJECTION;
  }
  const exposure = tunnelManager.getExposure(
    buildServiceTunnelExposureId(ctx.workspaceId, scriptName),
  );
  if (!exposure) {
    return EMPTY_TUNNEL_PROJECTION;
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
    : EMPTY_TUNNEL_PROJECTION;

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
    : EMPTY_TUNNEL_PROJECTION;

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
  const workspaceRuntimeList = options.runtimeStore.listForWorkspace(workspaceId);
  let runtimeEntries: Map<string, RuntimeEntry> | null = null;
  if (workspaceRuntimeList.length > 0) {
    runtimeEntries = new Map();
    for (let i = 0; i < workspaceRuntimeList.length; i += 1) {
      const entry = workspaceRuntimeList[i]!;
      runtimeEntries.set(entry.scriptName, entry);
    }
  }

  const payloads: WorkspaceScriptPayload[] = [];

  scriptConfigs.forEach((config, scriptName) => {
    const runtimeEntry = runtimeEntries?.get(scriptName) ?? null;
    payloads.push(buildConfiguredScriptPayload(scriptName, config, runtimeEntry, options));
  });

  if (runtimeEntries !== null) {
    for (const runtimeEntry of runtimeEntries.values()) {
      if (scriptConfigs.has(runtimeEntry.scriptName) || runtimeEntry.lifecycle !== "running") {
        continue;
      }
      payloads.push(buildOrphanRuntimePayload(runtimeEntry, options));
    }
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
  resolveWorkspaceDirectory,
  resolveHealth,
  logger,
}: {
  sessions: () => SessionEmitter[];
  runtimeStore: WorkspaceScriptRuntimeStore;
  projectConfigStore: Pick<ProjectConfigStore, "readForProjection">;
  tunnelManager?: Pick<TunnelManager, "getExposure"> | null;
  resolveWorkspaceDirectory: (workspaceId: string) => string | null | Promise<string | null>;
  resolveHealth?: (workspaceId: string, scriptName: string) => ScriptHealthState | null;
  logger: Logger;
}): (workspaceId: string, scripts?: ScriptHealthEntry[]) => Promise<void> {
  return async (workspaceId, scripts) => {
    try {
      const workspaceDirectory = await resolveWorkspaceDirectory(workspaceId);
      if (!workspaceDirectory) {
        return;
      }

      let scriptHealthByName: Map<string, ScriptHealthState> | null = null;
      if (scripts) {
        scriptHealthByName = new Map();
        for (let i = 0; i < scripts.length; i += 1) {
          const script = scripts[i]!;
          scriptHealthByName.set(script.scriptName, script.health);
        }
      }

      const projected = buildWorkspaceScriptPayloads({
        workspaceId,
        paseoConfig: await readPaseoConfigForProjection({
          workspaceDirectory,
          logger,
          projectConfigStore,
        }),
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
    } catch (error) {
      logger.warn({ err: error, workspaceId }, "Failed to project workspace script status");
    }
  };
}
