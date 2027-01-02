import {
  loadPluginExecutionApprovals,
  loadPluginExecutionBypass,
  savePluginExecutionApprovals,
  savePluginExecutionBypass,
  type PluginExecutionApprovalStorage,
  type PluginExecutionDecision,
  type StoredPluginExecutionApproval,
  type StoredPluginExecutionApprovals,
} from "./storage";

export interface PluginExecutionApprovalRequest {
  /** Monotonic ID so an answer for an older prompt can never answer a newer one. */
  id: number;
  serverId: string;
  pluginId: string;
  /** `"changed"` when the plugin was approved for code other than the code being asked about. */
  reason: "first_run" | "changed";
  /** The code being asked about. */
  clientBundleHash: string;
}

/** A host's client plugin and the SHA-256 of the client bundle it would run. */
export interface PluginExecutionCode {
  id: string;
  clientBundleHash: string;
}

export type PluginExecutionCodeVerdict = "approved" | "declined" | "unreviewed" | "changed";

export interface PluginExecutionApprovalQueueState {
  /** The prompt currently at the front of the queue, or null when idle. */
  current: PluginExecutionApprovalRequest | null;
  /** Number of prompts waiting in the queue, including `current`. */
  pendingCount: number;
  /** 1-based position in the active review batch, or 0 when idle. */
  step: number;
  /** Total prompts in the active review batch, or 0 when idle. */
  totalInBatch: number;
}

const IDLE_QUEUE_STATE: PluginExecutionApprovalQueueState = {
  current: null,
  pendingCount: 0,
  step: 0,
  totalInBatch: 0,
};

const EMPTY_SERVER_IDS: readonly string[] = Object.freeze([]);

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function pluginKey(serverId: string, pluginId: string): string {
  return `${serverId}\0${pluginId}`;
}

/**
 * Owns per-host client plugin execution consent and the sequential review queue.
 *
 * Decisions persist across reloads and reconnects keyed by `(serverId, pluginId)`. An approval
 * can be bound to one client bundle; a block applies to every bundle of the plugin.
 * Unreviewed and unhydrated entries fail closed so no client bundle can execute
 * before explicit user approval.
 */
export class PluginExecutionApprovals {
  private readonly approvals = new Map<string, Map<string, StoredPluginExecutionApproval>>();
  private readonly queue: PluginExecutionApprovalRequest[] = [];
  private readonly listeners = new Set<() => void>();
  private queueState: PluginExecutionApprovalQueueState = IDLE_QUEUE_STATE;
  private declinedServerIdsByPlugin = new Map<string, readonly string[]>();
  private nextRequestId = 1;
  private completedInBatch = 0;
  private hydrated = false;
  private bypass = false;
  private loadPromise: Promise<void> | null = null;
  /** Local edits recorded before storage hydration finishes win over older stored entries. */
  private readonly preHydrationOverrides = new Set<string>();
  private readonly preHydrationClearedHosts = new Set<string>();
  private preHydrationBypass: boolean | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private persistPending = false;
  private bypassPersistChain: Promise<void> = Promise.resolve();
  private bypassWriteGeneration = 0;
  private bypassPersistDirty = false;

  constructor(private readonly storage: PluginExecutionApprovalStorage) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  isHydrated(): boolean {
    return this.hydrated;
  }

  load(): Promise<void> {
    if (this.hydrated) return Promise.resolve();
    this.loadPromise ??= this.hydrate();
    return this.loadPromise;
  }

  getQueueState = (): PluginExecutionApprovalQueueState => this.queueState;

  isBypassEnabled(): boolean {
    return this.bypass;
  }

  /** Returns `null` before storage hydrates unless modified locally so switches avoid flashing. */
  getBypassState = (): boolean | null =>
    !this.hydrated && this.preHydrationBypass === null ? null : this.bypass;

  /** True while turning bypass off is enforced in memory but removing the saved flag failed. */
  isBypassDisableUnsaved = (): boolean => this.bypassPersistDirty;

  setBypassEnabled(enabled: boolean): Promise<void> {
    const previous = this.bypass;
    const recordedPreHydration = !this.hydrated && this.preHydrationBypass !== enabled;
    if (!this.hydrated) {
      this.preHydrationBypass = enabled;
    }
    this.bypass = enabled;
    const removedPending = enabled ? this.pruneQueue(() => true) : false;
    if (
      previous === enabled &&
      !removedPending &&
      !recordedPreHydration &&
      !this.bypassPersistDirty
    ) {
      return Promise.resolve();
    }
    this.publish();
    const generation = ++this.bypassWriteGeneration;
    const run = this.bypassPersistChain.then(async () => {
      if (generation !== this.bypassWriteGeneration) return undefined;
      await savePluginExecutionBypass(this.storage, enabled);
      if (generation === this.bypassWriteGeneration && this.bypassPersistDirty) {
        this.bypassPersistDirty = false;
        this.publish();
      }
      return undefined;
    });
    this.bypassPersistChain = run.catch(() => undefined);
    return run.catch((error) => {
      console.warn("[Plugins] Failed to save client execution approval bypass", error);
      if (generation === this.bypassWriteGeneration) {
        if (enabled) {
          // Enabling bypass failed to persist; roll back to fail-closed.
          this.bypass = false;
          if (!this.hydrated) {
            this.preHydrationBypass = false;
          }
          this.bypassPersistDirty = false;
          this.publish();
        } else {
          // Disabling bypass stays enforced in memory; mark dirty so a retry persists cleanly.
          this.bypassPersistDirty = true;
          this.publish();
        }
      }
      throw error;
    });
  }

  getDecision(serverId: string, pluginId: string): PluginExecutionDecision | null {
    const approval = this.getApproval(serverId, pluginId);
    if (approval === undefined) return null;
    return typeof approval === "string" ? approval : approval.decision;
  }

  /**
   * The decision that applies to the plugin now, for display. `null` while a prompt is waiting, so a
   * plugin whose code changed reads like one that has not been answered yet.
   */
  getEffectiveDecision(serverId: string, pluginId: string): PluginExecutionDecision | null {
    if (this.bypass || this.findPrompt(serverId, pluginId) !== -1) return null;
    return this.getDecision(serverId, pluginId);
  }

  /** Hosts where `pluginId` is currently blocked on this device (not bypassed or pending prompt). */
  getDeclinedServerIds(pluginId: string): readonly string[] {
    return this.declinedServerIdsByPlugin.get(pluginId) ?? EMPTY_SERVER_IDS;
  }

  getDecidedPluginIds(serverId: string): string[] {
    const hostMap = this.approvals.get(serverId);
    return hostMap ? [...hostMap.keys()] : [];
  }

  /**
   * Answers whether this exact client bundle may run. An approval with no recorded code is bound
   * to `clientBundleHash` here, so call this only for a bundle that runs when approved. Reads
   * `"unreviewed"` before storage hydrates unless the plugin was decided locally.
   */
  admitCode(
    serverId: string,
    pluginId: string,
    clientBundleHash: string,
  ): PluginExecutionCodeVerdict {
    if (this.hydrated ? this.bypass : this.preHydrationBypass === true) {
      return "approved";
    }
    const approval = this.getApproval(serverId, pluginId);
    if (approval === undefined) return "unreviewed";
    if (approval === "declined") return "declined";
    if (approval === "approved") {
      this.recordApproval(serverId, pluginId, { decision: "approved", clientBundleHash });
      this.schedulePersist();
      return "approved";
    }
    return approval.clientBundleHash === clientBundleHash ? "approved" : "changed";
  }

  /**
   * Aligns queued prompts for `serverId` with the host's current compatible client plugins.
   * Plugins no longer present or no longer needing an answer are pruned; the rest are enqueued
   * in arrival order. A queued prompt whose code changed is replaced in place under a new ID.
   */
  reconcileHostPlugins(serverId: string, plugins: readonly PluginExecutionCode[]): void {
    if (!this.hydrated) return;
    if (this.bypass) {
      if (this.pruneQueue((item) => item.serverId === serverId)) {
        this.publish();
      }
      return;
    }
    const activeIds = new Set(plugins.map((plugin) => plugin.id));
    let changed = this.pruneQueue(
      (item) => item.serverId === serverId && !activeIds.has(item.pluginId),
    );
    for (const { id: pluginId, clientBundleHash } of plugins) {
      const verdict = this.admitCode(serverId, pluginId, clientBundleHash);
      if (verdict === "approved" || verdict === "declined") {
        changed = this.prunePrompt(serverId, pluginId) || changed;
      } else {
        const reason = verdict === "changed" ? "changed" : "first_run";
        changed = this.enqueuePrompt({ serverId, pluginId, reason, clientBundleHash }) || changed;
      }
    }
    if (changed) {
      this.publish();
    }
  }

  /** Answers the active prompt with `requestId`; answers for any other ID are ignored. */
  answer(requestId: number, decision: PluginExecutionDecision): void {
    const current = this.queue[0];
    if (!current || current.id !== requestId) return;
    this.queue.shift();
    if (this.queue.length > 0) {
      this.completedInBatch += 1;
    } else {
      this.completedInBatch = 0;
    }
    const { serverId, pluginId, clientBundleHash } = current;
    this.recordApproval(
      serverId,
      pluginId,
      decision === "approved" ? { decision, clientBundleHash } : decision,
    );
    this.schedulePersist();
    this.publish();
  }

  /**
   * Declines every remaining queued prompt and empties the queue so dismissing the
   * modal or bottom sheet always closes cleanly on every platform.
   */
  dismissQueue(): void {
    if (this.queue.length === 0) return;
    const remaining = this.queue.splice(0);
    this.completedInBatch = 0;
    for (const item of remaining) {
      this.recordApproval(item.serverId, item.pluginId, "declined");
    }
    this.schedulePersist();
    this.publish();
  }

  /**
   * Directly records a user decision (e.g. Allow or Block from Plugins). No code is at hand here,
   * so an approval binds to the next bundle admitted.
   */
  setDecision(serverId: string, pluginId: string, decision: PluginExecutionDecision): void {
    const previous = this.getApproval(serverId, pluginId);
    const removedPending = this.prunePrompt(serverId, pluginId);
    if (previous === decision && !removedPending) return;
    this.recordApproval(serverId, pluginId, decision);
    this.schedulePersist();
    this.publish();
  }

  /** Clears a plugin's saved decision and any pending prompt (e.g. after explicit uninstall). */
  clearPlugin(serverId: string, pluginId: string): void {
    const hadDecision = this.removeApproval(serverId, pluginId);
    const removedPending = this.prunePrompt(serverId, pluginId);
    if (!hadDecision && !removedPending) return;
    this.schedulePersist();
    this.publish();
  }

  /**
   * Clears saved decisions and pending prompts for plugins no longer present in the host's
   * installed plugin list (e.g. uninstalled via CLI or another client). Disabled plugins stay
   * in `installedPluginIds` and keep their decisions.
   */
  pruneHostPlugins(serverId: string, installedPluginIds: readonly string[]): void {
    if (!this.hydrated) return;
    const installed = new Set(installedPluginIds);
    let hadDecision = false;
    const hostMap = this.approvals.get(serverId);
    if (hostMap) {
      for (const pluginId of hostMap.keys()) {
        if (!installed.has(pluginId) && this.removeApproval(serverId, pluginId)) {
          hadDecision = true;
        }
      }
    }
    const removedPending = this.pruneQueue(
      (item) => item.serverId === serverId && !installed.has(item.pluginId),
    );
    if (!hadDecision && !removedPending) return;
    this.schedulePersist();
    this.publish();
  }

  /** Drops transient queued prompts for a disconnected or unmounted host without forgetting trust. */
  clearHostPending(serverId: string): void {
    if (!this.pruneQueue((item) => item.serverId === serverId)) return;
    this.publish();
  }

  /** Clears all persisted decisions and pending prompts for a removed or re-keyed host. */
  clearHost(serverId: string): void {
    if (!this.hydrated) {
      this.preHydrationClearedHosts.add(serverId);
      for (const key of this.preHydrationOverrides) {
        if (key.startsWith(`${serverId}\0`)) {
          this.preHydrationOverrides.delete(key);
        }
      }
    }
    const hadDecisions = this.approvals.delete(serverId);
    const removedPending = this.pruneQueue((item) => item.serverId === serverId);
    if (!hadDecisions && !removedPending) return;
    this.schedulePersist();
    this.publish();
  }

  /** Waits for any queued storage writes to settle; useful in tests. */
  flushPersistence(): Promise<void> {
    return Promise.all([this.persistChain, this.bypassPersistChain]).then(() => undefined);
  }

  private async hydrate(): Promise<void> {
    const [loaded, loadedBypass] = await Promise.all([
      loadPluginExecutionApprovals(this.storage).catch((error) => {
        console.warn("[Plugins] Failed to load client execution approvals", error);
        return {} as StoredPluginExecutionApprovals;
      }),
      loadPluginExecutionBypass(this.storage).catch((error) => {
        console.warn("[Plugins] Failed to load client execution approval bypass", error);
        return false;
      }),
    ]);
    for (const [serverId, entries] of Object.entries(loaded)) {
      if (this.preHydrationClearedHosts.has(serverId)) continue;
      for (const [pluginId, approval] of Object.entries(entries)) {
        if (this.preHydrationOverrides.has(pluginKey(serverId, pluginId))) continue;
        this.writeApprovalToMap(serverId, pluginId, approval);
      }
    }
    this.bypass = this.preHydrationBypass ?? loadedBypass;
    const hadPreHydrationDecisionEdits =
      this.preHydrationOverrides.size > 0 || this.preHydrationClearedHosts.size > 0;
    this.preHydrationOverrides.clear();
    this.preHydrationClearedHosts.clear();
    this.preHydrationBypass = null;
    if (this.bypass) {
      this.pruneQueue(() => true);
    }
    this.hydrated = true;
    if (hadPreHydrationDecisionEdits) {
      this.schedulePersist();
    }
    this.publish();
  }

  private getApproval(
    serverId: string,
    pluginId: string,
  ): StoredPluginExecutionApproval | undefined {
    return this.approvals.get(serverId)?.get(pluginId);
  }

  private recordApproval(
    serverId: string,
    pluginId: string,
    approval: StoredPluginExecutionApproval,
  ): void {
    if (!this.hydrated) {
      this.preHydrationOverrides.add(pluginKey(serverId, pluginId));
    }
    this.writeApprovalToMap(serverId, pluginId, approval);
  }

  private writeApprovalToMap(
    serverId: string,
    pluginId: string,
    approval: StoredPluginExecutionApproval,
  ): void {
    let hostMap = this.approvals.get(serverId);
    if (!hostMap) {
      hostMap = new Map();
      this.approvals.set(serverId, hostMap);
    }
    hostMap.set(pluginId, approval);
  }

  private removeApproval(serverId: string, pluginId: string): boolean {
    if (!this.hydrated) {
      this.preHydrationOverrides.add(pluginKey(serverId, pluginId));
    }
    const hostMap = this.approvals.get(serverId);
    if (!hostMap || !hostMap.delete(pluginId)) return false;
    if (hostMap.size === 0) {
      this.approvals.delete(serverId);
    }
    return true;
  }

  /** Queues a prompt, or replaces the plugin's queued one in place when the code differs. */
  private enqueuePrompt(prompt: Omit<PluginExecutionApprovalRequest, "id">): boolean {
    const index = this.findPrompt(prompt.serverId, prompt.pluginId);
    if (index !== -1 && this.queue[index]!.clientBundleHash === prompt.clientBundleHash) {
      return false;
    }
    const request = { id: this.nextRequestId++, ...prompt };
    if (index === -1) {
      this.queue.push(request);
    } else {
      this.queue[index] = request;
    }
    return true;
  }

  private findPrompt(serverId: string, pluginId: string): number {
    return this.queue.findIndex((item) => item.serverId === serverId && item.pluginId === pluginId);
  }

  private prunePrompt(serverId: string, pluginId: string): boolean {
    return this.pruneQueue((item) => item.serverId === serverId && item.pluginId === pluginId);
  }

  private pruneQueue(predicate: (item: PluginExecutionApprovalRequest) => boolean): boolean {
    let removed = false;
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      if (predicate(this.queue[index]!)) {
        this.queue.splice(index, 1);
        removed = true;
      }
    }
    if (this.queue.length === 0) {
      this.completedInBatch = 0;
    }
    return removed;
  }

  private serializeApprovals(): StoredPluginExecutionApprovals {
    const serialized: StoredPluginExecutionApprovals = {};
    for (const [serverId, hostMap] of this.approvals) {
      if (hostMap.size === 0) continue;
      serialized[serverId] = Object.fromEntries(hostMap);
    }
    return serialized;
  }

  private schedulePersist(): void {
    if (!this.hydrated || this.persistPending) return;
    this.persistPending = true;
    this.persistChain = this.persistChain
      .then(async () => {
        while (this.persistPending) {
          this.persistPending = false;
          await savePluginExecutionApprovals(this.storage, this.serializeApprovals());
        }
        return undefined;
      })
      .catch((error) => {
        console.warn("[Plugins] Failed to save client execution approvals", error);
      });
  }

  private rebuildDeclinedServerIds(): void {
    const nextByPlugin = new Map<string, string[]>();
    if (!this.bypass) {
      for (const [serverId, hostMap] of this.approvals) {
        for (const pluginId of hostMap.keys()) {
          if (this.getEffectiveDecision(serverId, pluginId) !== "declined") continue;
          let serverIds = nextByPlugin.get(pluginId);
          if (!serverIds) {
            serverIds = [];
            nextByPlugin.set(pluginId, serverIds);
          }
          serverIds.push(serverId);
        }
      }
    }
    const next = new Map<string, readonly string[]>();
    for (const [pluginId, serverIds] of nextByPlugin) {
      serverIds.sort();
      const previous = this.declinedServerIdsByPlugin.get(pluginId);
      next.set(pluginId, previous && sameStringArray(previous, serverIds) ? previous : serverIds);
    }
    this.declinedServerIdsByPlugin = next;
  }

  private publish(): void {
    this.rebuildDeclinedServerIds();
    const current = this.queue[0] ?? null;
    const pendingCount = this.queue.length;
    const step = current ? this.completedInBatch + 1 : 0;
    const totalInBatch = current ? this.completedInBatch + pendingCount : 0;
    if (
      this.queueState.current !== current ||
      this.queueState.pendingCount !== pendingCount ||
      this.queueState.step !== step ||
      this.queueState.totalInBatch !== totalInBatch
    ) {
      this.queueState = current ? { current, pendingCount, step, totalInBatch } : IDLE_QUEUE_STATE;
    }
    for (const listener of this.listeners) {
      listener();
    }
  }
}
