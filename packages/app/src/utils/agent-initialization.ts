import { selectAgentTimelineState, useSessionStore } from "@/stores/session-store";

export type SetAgentInitializing = (agentId: string, initializing: boolean) => void;

export interface DeferredInit {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  timeoutId: ReturnType<typeof setTimeout> | null;
  requestDirection: "tail" | "after";
  serverId: string;
  agentId: string;
  owner?: object;
}

const initPromises = new Map<string, DeferredInit>();
export const INIT_TIMEOUT_MS = 65_000;

export function createHistorySyncTimeoutError(): Error {
  return new Error(`History sync timed out after ${Math.round(INIT_TIMEOUT_MS / 1000)}s`);
}

export function createSetAgentInitializing(
  serverId: string,
  setInitializingAgents: ReturnType<typeof useSessionStore.getState>["setInitializingAgents"],
): SetAgentInitializing {
  return (agentId, initializing) => {
    setInitializingAgents(serverId, (prev) => {
      if (prev.get(agentId) === initializing) {
        return prev;
      }
      const next = new Map(prev);
      next.set(agentId, initializing);
      return next;
    });
  };
}

export function getInitKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

export function getInitDeferred(key: string): DeferredInit | undefined {
  return initPromises.get(key);
}

export function createInitDeferred(input: {
  serverId: string;
  agentId: string;
  requestDirection: "tail" | "after";
  owner?: object;
}): DeferredInit {
  const key = getInitKey(input.serverId, input.agentId);
  let resolve!: () => void;
  let reject!: (error: Error) => void;

  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  const deferred: DeferredInit = {
    promise,
    resolve,
    reject,
    timeoutId: null,
    requestDirection: input.requestDirection,
    serverId: input.serverId,
    agentId: input.agentId,
    ...(input.owner ? { owner: input.owner } : {}),
  };
  initPromises.set(key, deferred);
  return deferred;
}

export function refreshInitTimeout(input: {
  key: string;
  onTimeout: () => void;
  timeoutMs?: number;
}): void {
  const timeoutId = setTimeout(input.onTimeout, input.timeoutMs ?? INIT_TIMEOUT_MS);
  const deferred = initPromises.get(input.key);
  if (!deferred) {
    clearTimeout(timeoutId);
    return;
  }
  if (deferred.timeoutId) {
    clearTimeout(deferred.timeoutId);
  }
  deferred.timeoutId = timeoutId;
}

export function refreshAgentInitializationTimeout(input: {
  key: string;
  agentId: string;
  setAgentInitializing: SetAgentInitializing;
}): void {
  refreshInitTimeout({
    key: input.key,
    onTimeout: () => {
      input.setAgentInitializing(input.agentId, false);
      rejectInitDeferred(input.key, createHistorySyncTimeoutError());
    },
  });
}

export function resolveInitDeferred(key: string): void {
  const deferred = initPromises.get(key);
  if (!deferred) {
    return;
  }
  if (deferred.timeoutId) {
    clearTimeout(deferred.timeoutId);
  }
  initPromises.delete(key);
  deferred.resolve();
}

export function rejectInitDeferred(key: string, error: Error): void {
  const deferred = initPromises.get(key);
  if (!deferred) {
    return;
  }
  if (deferred.timeoutId) {
    clearTimeout(deferred.timeoutId);
  }
  initPromises.delete(key);
  deferred.reject(error);
}

export function rejectInitDeferredsForServer(serverId: string, error: Error): void {
  const keys: string[] = [];
  for (const [key, deferred] of initPromises.entries()) {
    if (deferred.serverId === serverId) keys.push(key);
  }
  for (const key of keys) {
    rejectInitDeferred(key, error);
  }
}

/**
 * Runs one catch-up page fetch. A chat that is not synced yet counts as initializing until a page
 * lands, so its first tail replaces what is shown.
 */
export async function fetchWithAgentInitialization<T>(input: {
  serverId: string;
  agentId: string;
  direction: "tail" | "after";
  setAgentInitializing: SetAgentInitializing;
  owner?: object;
  isDiscarded?: (result: T) => boolean;
  /** When true, clears this attempt's deferred if the fetch finishes without resolving it. */
  terminal?: boolean;
  fetch: () => Promise<T>;
}): Promise<T> {
  const { serverId, agentId, setAgentInitializing } = input;
  const key = getInitKey(serverId, agentId);
  const session = useSessionStore.getState().sessions[serverId];
  if (selectAgentTimelineState(session, agentId).status === "synced" && !getInitDeferred(key)) {
    return input.fetch();
  }

  let deferred = getInitDeferred(key);
  if (!deferred) {
    deferred = createInitDeferred({
      serverId,
      agentId,
      requestDirection: input.direction,
      owner: input.owner,
    });
    void deferred.promise.catch(() => undefined);
  }
  refreshAgentInitializationTimeout({ key, agentId, setAgentInitializing });
  setAgentInitializing(agentId, true);
  try {
    const result = await input.fetch();
    if (input.isDiscarded?.(result) || input.terminal) {
      if (getInitDeferred(key) === deferred) {
        setAgentInitializing(agentId, false);
        rejectInitDeferred(key, new Error("Timeline initialization discarded"));
      }
      return result;
    }
    if (getInitDeferred(key) === deferred) {
      refreshAgentInitializationTimeout({ key, agentId, setAgentInitializing });
    }
    return result;
  } catch (error) {
    if (getInitDeferred(key) === deferred) {
      setAgentInitializing(agentId, false);
      rejectInitDeferred(key, error instanceof Error ? error : new Error(String(error)));
    }
    throw error;
  }
}

export interface AgentInitializationTracker {
  runFetch<T>(input: {
    agentId: string;
    direction: "tail" | "after";
    isDiscarded?: (result: T) => boolean;
    terminal?: boolean;
    fetch: () => Promise<T>;
  }): Promise<T>;
  settle(agentId: string): void;
  cancel(agentId: string, reason: string, options?: { clearFlag?: boolean }): void;
  dispose(reason: string): void;
}

/** Scopes catch-up initialization ownership to one timeline owner inside the shared registry. */
export function createAgentInitializationTracker(input: {
  serverId: string;
  setAgentInitializing: SetAgentInitializing;
}): AgentInitializationTracker {
  const { serverId, setAgentInitializing } = input;
  const owner = {};

  return {
    runFetch: (fetchInput) =>
      fetchWithAgentInitialization({
        serverId,
        agentId: fetchInput.agentId,
        direction: fetchInput.direction,
        setAgentInitializing,
        owner,
        isDiscarded: fetchInput.isDiscarded,
        terminal: fetchInput.terminal,
        fetch: fetchInput.fetch,
      }),
    settle(agentId) {
      const key = getInitKey(serverId, agentId);
      if (getInitDeferred(key)?.owner !== owner) return;
      setAgentInitializing(agentId, false);
      resolveInitDeferred(key);
    },
    cancel(agentId, reason, options) {
      const key = getInitKey(serverId, agentId);
      if (getInitDeferred(key)?.owner !== owner) return;
      if (options?.clearFlag !== false) setAgentInitializing(agentId, false);
      rejectInitDeferred(key, new Error(reason));
    },
    dispose(reason) {
      const owned: Array<{ key: string; agentId: string }> = [];
      for (const [key, deferred] of initPromises.entries()) {
        if (deferred.owner === owner) owned.push({ key, agentId: deferred.agentId });
      }
      const error = new Error(reason);
      for (const entry of owned) {
        setAgentInitializing(entry.agentId, false);
        rejectInitDeferred(entry.key, error);
      }
    },
  };
}
