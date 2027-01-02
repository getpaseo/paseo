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
  private readonly activeLaunches = new Map<string, Set<Promise<void>>>();
  private readonly exclusiveLaunches = new Set<string>();
  private readonly launchSeq = new Map<string, number>();

  async trackLaunch<T>(
    key: RuntimeEntryKey,
    task: (info: { hasOverlappingLaunch: () => boolean }) => Promise<T>,
  ): Promise<T> {
    const entryKey = this.toEntryKey(key);
    const seqAtAdmission = this.launchSeq.get(entryKey) ?? 0;
    const alreadyRunningAtAdmission = this.exclusiveLaunches.has(entryKey) || this.isRunning(key);
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });

    const active = this.activeLaunches.get(entryKey) ?? new Set<Promise<void>>();
    active.add(settled);
    this.activeLaunches.set(entryKey, active);

    try {
      return await task({
        hasOverlappingLaunch: () =>
          alreadyRunningAtAdmission || (this.launchSeq.get(entryKey) ?? 0) !== seqAtAdmission,
      });
    } finally {
      active.delete(settled);
      if (active.size === 0) {
        this.activeLaunches.delete(entryKey);
        this.launchSeq.delete(entryKey);
      }
      settle();
    }
  }

  async runExclusiveLaunch<T>(key: RuntimeEntryKey, task: () => Promise<T>): Promise<T> {
    const entryKey = this.toEntryKey(key);
    if (this.exclusiveLaunches.has(entryKey)) {
      throw new Error(`Script '${key.scriptName}' is already running`);
    }

    this.exclusiveLaunches.add(entryKey);
    this.launchSeq.set(entryKey, (this.launchSeq.get(entryKey) ?? 0) + 1);
    try {
      return await this.trackLaunch(key, () => task());
    } finally {
      this.exclusiveLaunches.delete(entryKey);
    }
  }

  async waitForLaunch(key: RuntimeEntryKey): Promise<void> {
    const entryKey = this.toEntryKey(key);
    let pending = this.activeLaunches.get(entryKey);
    while (pending && pending.size > 0) {
      await Promise.all(pending);
      pending = this.activeLaunches.get(entryKey);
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
