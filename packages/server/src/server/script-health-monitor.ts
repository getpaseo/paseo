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

function toServiceKey(workspaceId: string, scriptName: string): string {
  return `${workspaceId}\0${scriptName}`;
}

export class ScriptHealthMonitor {
  private readonly runtimeStore: WorkspaceScriptRuntimeStore;
  private readonly onChange: (workspaceId: string, scripts: ScriptHealthEntry[]) => void;
  private readonly pollIntervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly graceMs: number;
  private readonly failuresBeforeStopped: number;
  private readonly serviceStates = new Map<string, ServiceHealthState>();
  private readonly lastEmittedSnapshots = new Map<string, string>();

  private intervalHandle: NodeJS.Timeout | null = null;
  private pollInFlight = false;

  constructor({
    runtimeStore,
    onChange,
    pollIntervalMs = 3_000,
    probeTimeoutMs = 500,
    graceMs = 5_000,
    failuresBeforeStopped = 2,
  }: {
    runtimeStore: WorkspaceScriptRuntimeStore;
    onChange: (workspaceId: string, scripts: ScriptHealthEntry[]) => void;
    pollIntervalMs?: number;
    probeTimeoutMs?: number;
    graceMs?: number;
    failuresBeforeStopped?: number;
  }) {
    this.runtimeStore = runtimeStore;
    this.onChange = onChange;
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
      void this.poll();
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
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
    if (this.pollInFlight) {
      return;
    }

    this.pollInFlight = true;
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
        const scripts = this.buildWorkspaceScriptList(workspaceId);
        const snapshot = JSON.stringify(scripts);
        if (snapshot === this.lastEmittedSnapshots.get(workspaceId)) {
          continue;
        }

        this.lastEmittedSnapshots.set(workspaceId, snapshot);
        this.onChange(workspaceId, scripts);
      }
    } finally {
      this.pollInFlight = false;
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
      const socket = connectToLocalService(port);
      let settled = false;

      const finish = (healthy: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        socket.destroy();
        resolve(healthy);
      };

      socket.setTimeout(this.probeTimeoutMs);
      socket.once("connect", () => finish(true));
      socket.once("timeout", () => finish(false));
      socket.once("error", () => finish(false));
    });
  }
}
