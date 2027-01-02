export interface ScriptRuntimeEntry {
  workspaceId: string;
  scriptName: string;
  type: "script" | "service";
  lifecycle: "running" | "stopped";
  terminalId: string;
  exitCode: number | null;
  port?: number | null;
}

export interface RunningServiceRuntimeEntry extends ScriptRuntimeEntry {
  type: "service";
  lifecycle: "running";
  port: number;
}

interface RuntimeEntryKey {
  workspaceId: string;
  scriptName: string;
}

export interface ScriptLaunchClaim {
  release(): void;
}

function isRunningService(entry: ScriptRuntimeEntry): entry is RunningServiceRuntimeEntry {
  return (
    entry.type === "service" &&
    entry.lifecycle === "running" &&
    typeof entry.port === "number" &&
    entry.port > 0
  );
}

export class WorkspaceScriptRuntimeStore {
  private readonly listeners = new Set<() => void>();
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  private readonly entries = new Map<string, ScriptRuntimeEntry>();
  private readonly scriptsByWorkspace = new Map<string, Set<string>>();
  private readonly inFlightLaunches = new Map<
    string,
    { claim: ScriptLaunchClaim; settled: Promise<void> }
  >();

  claimLaunch(key: RuntimeEntryKey): ScriptLaunchClaim | null {
    const entryKey = this.toEntryKey(key);
    if (this.inFlightLaunches.has(entryKey)) {
      return null;
    }

    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });

    const claim: ScriptLaunchClaim = {
      release: () => {
        if (this.inFlightLaunches.get(entryKey)?.claim !== claim) {
          return;
        }
        this.inFlightLaunches.delete(entryKey);
        settle();
      },
    };

    this.inFlightLaunches.set(entryKey, { claim, settled });
    return claim;
  }

  hasLaunchClaim(key: RuntimeEntryKey, claim: ScriptLaunchClaim): boolean {
    return this.inFlightLaunches.get(this.toEntryKey(key))?.claim === claim;
  }

  async waitForLaunch(key: RuntimeEntryKey): Promise<void> {
    const entryKey = this.toEntryKey(key);
    let pending = this.inFlightLaunches.get(entryKey);
    while (pending) {
      await pending.settled;
      pending = this.inFlightLaunches.get(entryKey);
    }
  }

  get(key: RuntimeEntryKey): ScriptRuntimeEntry | null {
    const entry = this.entries.get(this.toEntryKey(key));
    return entry ? { ...entry } : null;
  }

  set(entry: ScriptRuntimeEntry): void {
    const workspaceKey = this.toWorkspaceKey(entry.workspaceId);
    const entryKey = this.toEntryKey(entry);
    const previous = this.entries.get(entryKey);
    if (previous) {
      this.removeScriptFromWorkspaceIndex(previous.workspaceId, previous.scriptName);
    }

    this.entries.set(entryKey, { ...entry });
    this.addScriptToWorkspaceIndex(workspaceKey, entry.scriptName);
    this.changed();
  }

  remove(key: RuntimeEntryKey): void {
    const entryKey = this.toEntryKey(key);
    const existing = this.entries.get(entryKey);
    if (!existing) {
      return;
    }

    this.entries.delete(entryKey);
    this.removeScriptFromWorkspaceIndex(existing.workspaceId, existing.scriptName);
    this.changed();
  }

  listForWorkspace(workspaceId: string): ScriptRuntimeEntry[] {
    const scriptNames = this.scriptsByWorkspace.get(this.toWorkspaceKey(workspaceId));
    if (!scriptNames) {
      return [];
    }

    const entries: ScriptRuntimeEntry[] = [];
    for (const scriptName of scriptNames) {
      const entry = this.entries.get(
        this.toEntryKey({
          workspaceId,
          scriptName,
        }),
      );
      if (entry) {
        entries.push({ ...entry });
      }
    }
    return entries;
  }

  listRunningServices(): RunningServiceRuntimeEntry[] {
    const services: RunningServiceRuntimeEntry[] = [];
    for (const entry of this.entries.values()) {
      if (isRunningService(entry)) {
        services.push({ ...entry });
      }
    }
    return services;
  }

  listRunningServicesForWorkspace(workspaceId: string): RunningServiceRuntimeEntry[] {
    return this.listForWorkspace(workspaceId).filter(isRunningService);
  }

  removeForWorkspace(workspaceId: string): void {
    for (const entry of this.listForWorkspace(workspaceId)) {
      this.entries.delete(this.toEntryKey(entry));
    }
    this.scriptsByWorkspace.delete(this.toWorkspaceKey(workspaceId));
    this.changed();
  }

  isRunning(key: RuntimeEntryKey): boolean {
    return this.get(key)?.lifecycle === "running";
  }

  private addScriptToWorkspaceIndex(workspaceKey: string, scriptName: string): void {
    const scripts = this.scriptsByWorkspace.get(workspaceKey) ?? new Set<string>();
    scripts.add(scriptName);
    this.scriptsByWorkspace.set(workspaceKey, scripts);
  }

  private removeScriptFromWorkspaceIndex(workspaceId: string, scriptName: string): void {
    const workspaceKey = this.toWorkspaceKey(workspaceId);
    const scripts = this.scriptsByWorkspace.get(workspaceKey);
    if (!scripts) {
      return;
    }

    scripts.delete(scriptName);
    if (scripts.size === 0) {
      this.scriptsByWorkspace.delete(workspaceKey);
    }
  }

  private toEntryKey(key: RuntimeEntryKey): string {
    return `${this.toWorkspaceKey(key.workspaceId)}::${key.scriptName}`;
  }

  private toWorkspaceKey(workspaceId: string): string {
    return workspaceId;
  }
}
