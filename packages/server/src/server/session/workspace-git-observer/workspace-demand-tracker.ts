import { resolve } from "node:path";
import { ACTIVE_WORKSPACE_POLICY_DEFAULTS } from "./active-workspace-policy.js";

export interface WorkspaceDemandTrackerOptions {
  /** Lease duration in ms for explicit workspace touches. */
  demandLeaseMs?: number;
  /** Clock provider for deterministic testing; defaults to Date.now. */
  now?: () => number;
  /** Invoked when one or more timed leases expire and shrink the demanded set. */
  onLeaseExpired?: () => void;
}

export interface WorkspaceDemandTracker {
  /** Records a timed demand lease for a workspace ID (e.g. create, import, recover). */
  touchWorkspace(workspaceId: string, nowMs?: number): void;
  /** Records a timed demand lease for a workspace directory (e.g. checkout status, refresh, git mutation). */
  touchCwd(cwd: string, nowMs?: number): void;
  /** Tracks an active workspace-scoped subscription. Returns an idempotent release function. */
  retainSubscription(key: string, workspaceId: string): () => void;
  /** Tracks an active cwd-scoped subscription (diff, file explorer). Returns an idempotent release function. */
  retainCwdSubscription(key: string, cwd: string): () => void;
  /** Clears all timed leases and subscriptions for a workspace ID (e.g. on archive/remove). */
  clearWorkspace(workspaceId: string): boolean;
  /** Returns all workspace IDs currently demanded by active subscriptions or unexpired leases. */
  getDemandedWorkspaceIds(nowMs?: number): Set<string>;
  /** Returns all resolved cwds currently demanded by active subscriptions or unexpired leases. */
  getDemandedCwds(nowMs?: number): Set<string>;
  /** Drops expired leases; returns true if the demanded set changed. */
  pruneExpired(nowMs?: number): boolean;
  /** Cancels any pending expiry timer and clears all tracked demand. */
  dispose(): void;
}

interface SubscriptionEntry {
  value: string;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

export function createWorkspaceDemandTracker(
  options: WorkspaceDemandTrackerOptions = {},
): WorkspaceDemandTracker {
  const demandLeaseMs = options.demandLeaseMs ?? ACTIVE_WORKSPACE_POLICY_DEFAULTS.demandLeaseMs;
  const now = options.now ?? (() => Date.now());
  const onLeaseExpired = options.onLeaseExpired;

  const workspaceLeases = new Map<string, number>();
  const cwdLeases = new Map<string, number>();
  const workspaceSubscriptions = new Map<string, SubscriptionEntry>();
  const cwdSubscriptions = new Map<string, SubscriptionEntry>();

  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function clearExpiryTimer(): void {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  }

  function findNextExpiryMs(): number | null {
    let earliest: number | null = null;
    for (const expiresAtMs of workspaceLeases.values()) {
      if (earliest === null || expiresAtMs < earliest) {
        earliest = expiresAtMs;
      }
    }
    for (const expiresAtMs of cwdLeases.values()) {
      if (earliest === null || expiresAtMs < earliest) {
        earliest = expiresAtMs;
      }
    }
    return earliest;
  }

  function scheduleNextExpiry(referenceNowMs: number): void {
    clearExpiryTimer();
    if (disposed) {
      return;
    }
    const nextExpiryMs = findNextExpiryMs();
    if (nextExpiryMs === null) {
      return;
    }
    const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(0, nextExpiryMs - referenceNowMs));
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      if (disposed) {
        return;
      }
      const changed = pruneExpired(now());
      if (changed) {
        onLeaseExpired?.();
      }
    }, delayMs);
    expiryTimer.unref?.();
  }

  function pruneExpired(nowMs?: number): boolean {
    const currentNowMs = nowMs ?? now();
    let changed = false;

    for (const [workspaceId, expiresAtMs] of workspaceLeases) {
      if (expiresAtMs <= currentNowMs) {
        workspaceLeases.delete(workspaceId);
        changed = true;
      }
    }
    for (const [cwd, expiresAtMs] of cwdLeases) {
      if (expiresAtMs <= currentNowMs) {
        cwdLeases.delete(cwd);
        changed = true;
      }
    }

    scheduleNextExpiry(currentNowMs);
    return changed;
  }

  function touchLease(leases: Map<string, number>, key: string, nowMs?: number): void {
    if (disposed) {
      return;
    }
    const currentNowMs = nowMs ?? now();
    const nextExpiresAtMs = currentNowMs + demandLeaseMs;
    const existing = leases.get(key);
    if (existing === undefined || nextExpiresAtMs > existing) {
      leases.set(key, nextExpiresAtMs);
    }
    scheduleNextExpiry(currentNowMs);
  }

  function retainEntry(
    entries: Map<string, SubscriptionEntry>,
    key: string,
    value: string,
  ): () => void {
    if (disposed) {
      return () => {};
    }
    const entry: SubscriptionEntry = { value };
    entries.set(key, entry);
    return () => {
      if (entries.get(key) === entry) {
        entries.delete(key);
      }
    };
  }

  return {
    touchWorkspace(workspaceId, nowMs) {
      touchLease(workspaceLeases, workspaceId, nowMs);
    },

    touchCwd(cwd, nowMs) {
      touchLease(cwdLeases, resolve(cwd), nowMs);
    },

    retainSubscription(key, workspaceId) {
      return retainEntry(workspaceSubscriptions, key, workspaceId);
    },

    retainCwdSubscription(key, cwd) {
      return retainEntry(cwdSubscriptions, key, resolve(cwd));
    },

    clearWorkspace(workspaceId) {
      let removed = workspaceLeases.delete(workspaceId);
      for (const [key, entry] of workspaceSubscriptions) {
        if (entry.value === workspaceId) {
          workspaceSubscriptions.delete(key);
          removed = true;
        }
      }
      if (removed) {
        scheduleNextExpiry(now());
      }
      return removed;
    },

    getDemandedWorkspaceIds(nowMs) {
      const currentNowMs = nowMs ?? now();
      const result = new Set<string>();
      for (const entry of workspaceSubscriptions.values()) {
        result.add(entry.value);
      }
      for (const [workspaceId, expiresAtMs] of workspaceLeases) {
        if (expiresAtMs > currentNowMs) {
          result.add(workspaceId);
        }
      }
      return result;
    },

    getDemandedCwds(nowMs) {
      const currentNowMs = nowMs ?? now();
      const result = new Set<string>();
      for (const entry of cwdSubscriptions.values()) {
        result.add(entry.value);
      }
      for (const [cwd, expiresAtMs] of cwdLeases) {
        if (expiresAtMs > currentNowMs) {
          result.add(cwd);
        }
      }
      return result;
    },

    pruneExpired,

    dispose() {
      disposed = true;
      clearExpiryTimer();
      workspaceLeases.clear();
      cwdLeases.clear();
      workspaceSubscriptions.clear();
      cwdSubscriptions.clear();
    },
  };
}
