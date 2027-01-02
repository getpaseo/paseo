import type { Logger } from "pino";
import { connectToLocalService } from "./local-service-connection.js";
import type {
  RunningServiceRuntimeEntry,
  WorkspaceScriptRuntimeStore,
} from "./workspace-script-runtime-store.js";

export type ScriptHealthState = "pending" | "healthy" | "unhealthy";

export interface ScriptHealthEntry {
  scriptName: string;
  port: number;
  health: ScriptHealthState;
}

interface ServiceHealthState {
  workspaceId: string;
  scriptName: string;
  port: number;
  health: ScriptHealthState;
  consecutiveFailures: number;
  registeredAt: number;
}

interface ProbeSocket {
  setTimeout(timeout: number): unknown;
  once(event: "connect" | "timeout" | "error" | "close", listener: () => void): unknown;
  destroy(): unknown;
}

function toServiceKey(workspaceId: string, scriptName: string): string {
  return `${workspaceId}\0${scriptName}`;
}

export class ScriptHealthMonitor {
  private readonly runtimeStore: WorkspaceScriptRuntimeStore;
  private readonly onChange: (workspaceId: string, scripts: ScriptHealthEntry[]) => void;
  private readonly logger?: Pick<Logger, "warn">;
  private readonly connectToService: (port: number) => ProbeSocket;
  private readonly pollIntervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly graceMs: number;
  private readonly failuresBeforeStopped: number;
  private readonly serviceStates = new Map<string, ServiceHealthState>();
  private readonly lastEmittedSnapshots = new Map<string, string>();
  private readonly activeProbeCancels = new Set<() => void>();

  private intervalHandle: NodeJS.Timeout | null = null;
  private lifecycleGeneration = 0;
  private inFlightGeneration: number | null = null;

  constructor({
    runtimeStore,
    onChange,
    logger,
    connectToService = connectToLocalService,
    pollIntervalMs = 3_000,
    probeTimeoutMs = 500,
    graceMs = 5_000,
    failuresBeforeStopped = 2,
  }: {
    runtimeStore: WorkspaceScriptRuntimeStore;
    onChange: (workspaceId: string, scripts: ScriptHealthEntry[]) => void;
    logger?: Pick<Logger, "warn">;
    connectToService?: (port: number) => ProbeSocket;
    pollIntervalMs?: number;
    probeTimeoutMs?: number;
    graceMs?: number;
    failuresBeforeStopped?: number;
  }) {
    this.runtimeStore = runtimeStore;
    this.onChange = onChange;
    this.logger = logger;
    this.connectToService = connectToService;
    this.pollIntervalMs = pollIntervalMs;
    this.probeTimeoutMs = probeTimeoutMs;
    this.graceMs = graceMs;
    this.failuresBeforeStopped = failuresBeforeStopped;
  }

  start(): void {
    if (this.intervalHandle) {
      return;
    }

    const now = Date.now();
    for (const service of this.runtimeStore.listRunningServices()) {
      this.getOrCreateState(service, now);
    }

    this.intervalHandle = setInterval(() => {
      void this.poll().catch(() => {});
    }, this.pollIntervalMs);
    this.intervalHandle.unref?.();
  }

  stop(): void {
    this.lifecycleGeneration += 1;
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    const cancels = Array.from(this.activeProbeCancels);
    this.activeProbeCancels.clear();
    for (const cancel of cancels) {
      cancel();
    }
    this.inFlightGeneration = null;
  }

  invalidateWorkspace(workspaceId: string): void {
    const scripts = this.buildWorkspaceScriptList(workspaceId);
    const snapshot = JSON.stringify(scripts);
    if (snapshot === this.lastEmittedSnapshots.get(workspaceId)) {
      return;
    }

    this.lastEmittedSnapshots.set(workspaceId, snapshot);
    this.onChange(workspaceId, scripts);
  }

  getHealthForScript(workspaceId: string, scriptName: string): ScriptHealthState | null {
    const key = toServiceKey(workspaceId, scriptName);
    const runtime = this.runtimeStore.get({ workspaceId, scriptName });
    if (
      !runtime ||
      runtime.type !== "service" ||
      runtime.lifecycle !== "running" ||
      typeof runtime.port !== "number" ||
      runtime.port <= 0
    ) {
      this.serviceStates.delete(key);
      return null;
    }

    const state = this.getOrCreateState(
      { workspaceId, scriptName, port: runtime.port },
      Date.now(),
    );
    return state.health;
  }

  private async poll(): Promise<void> {
    if (!this.intervalHandle || this.inFlightGeneration === this.lifecycleGeneration) {
      return;
    }

    const generation = this.lifecycleGeneration;
    this.inFlightGeneration = generation;
    try {
      const services = this.runtimeStore.listRunningServices();
      const activeKeys = new Set(
        services.map((service) => toServiceKey(service.workspaceId, service.scriptName)),
      );
      const changedWorkspaceIds = new Set<string>();
      const now = Date.now();

      const probeTargets = services
        .map((service) => ({ service, state: this.getOrCreateState(service, now) }))
        .filter(({ state }) => now - state.registeredAt >= this.graceMs);
      const healthResults = await Promise.all(
        probeTargets.map(({ service }) => this.probePort(service.port)),
      );
      if (!this.intervalHandle || this.lifecycleGeneration !== generation) {
        return;
      }

      for (let i = 0; i < probeTargets.length; i += 1) {
        const { service, state } = probeTargets[i];
        const isHealthy = healthResults[i];
        const previousHealth = state.health;

        if (isHealthy) {
          state.consecutiveFailures = 0;
          state.health = "healthy";
        } else {
          state.consecutiveFailures += 1;
          if (state.consecutiveFailures >= this.failuresBeforeStopped) {
            state.health = "unhealthy";
          }
        }

        if (state.health !== previousHealth) {
          changedWorkspaceIds.add(service.workspaceId);
        }
      }

      this.pruneRemovedServices(activeKeys);

      for (const workspaceId of changedWorkspaceIds) {
        if (!this.intervalHandle || this.lifecycleGeneration !== generation) {
          return;
        }
        const scripts = this.buildWorkspaceScriptList(workspaceId);
        const snapshot = JSON.stringify(scripts);
        if (snapshot === this.lastEmittedSnapshots.get(workspaceId)) {
          continue;
        }

        this.lastEmittedSnapshots.set(workspaceId, snapshot);
        this.onChange(workspaceId, scripts);
      }
    } catch (error) {
      this.logger?.warn({ err: error }, "Script health poll failed");
    } finally {
      if (this.inFlightGeneration === generation) {
        this.inFlightGeneration = null;
      }
    }
  }

  private getOrCreateState(
    service: Pick<RunningServiceRuntimeEntry, "workspaceId" | "scriptName" | "port">,
    registeredAt: number,
  ): ServiceHealthState {
    const key = toServiceKey(service.workspaceId, service.scriptName);
    const existing = this.serviceStates.get(key);
    if (existing && existing.port === service.port) {
      return existing;
    }

    const state: ServiceHealthState = {
      workspaceId: service.workspaceId,
      scriptName: service.scriptName,
      port: service.port,
      health: "pending",
      consecutiveFailures: 0,
      registeredAt,
    };
    this.serviceStates.set(key, state);
    return state;
  }

  private pruneRemovedServices(activeKeys: Set<string>): void {
    for (const [key, state] of this.serviceStates.entries()) {
      if (activeKeys.has(key)) {
        continue;
      }
      this.serviceStates.delete(key);
      this.lastEmittedSnapshots.delete(state.workspaceId);
    }
  }

  private buildWorkspaceScriptList(workspaceId: string): ScriptHealthEntry[] {
    return this.runtimeStore.listRunningServicesForWorkspace(workspaceId).flatMap((service) => {
      const state = this.serviceStates.get(toServiceKey(workspaceId, service.scriptName));
      if (!state || state.port !== service.port) {
        return [];
      }
      return [
        {
          scriptName: service.scriptName,
          port: service.port,
          health: state.health,
        },
      ];
    });
  }

  private probePort(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      let socket: ProbeSocket;
      try {
        socket = this.connectToService(port);
      } catch {
        resolve(false);
        return;
      }

      let settled = false;

      const finish = (healthy: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        this.activeProbeCancels.delete(cancel);
        socket.destroy();
        resolve(healthy);
      };

      const cancel = () => finish(false);

      socket.setTimeout(this.probeTimeoutMs);
      socket.once("connect", () => finish(true));
      socket.once("timeout", () => finish(false));
      socket.once("error", () => finish(false));
      socket.once("close", () => finish(false));
      if (!settled) {
        this.activeProbeCancels.add(cancel);
      }
    });
  }
}
