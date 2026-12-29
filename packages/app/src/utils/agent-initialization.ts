import { selectAgentTimelineState, useSessionStore } from "@/stores/session-store";

export type SetAgentInitializing = (agentId: string, initializing: boolean) => void;

export interface DeferredInit {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  timeoutId: ReturnType<typeof setTimeout> | null;
  requestDirection: "tail" | "after";
  serverId?: string;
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

export function createInitDeferred(
  key: string,
  requestDirection: "tail" | "after",
  serverId?: string,
): DeferredInit {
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
    requestDirection,
    ...(serverId !== undefined ? { serverId } : {}),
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
  const prefix = `${serverId}:`;
  const matching: Array<[string, DeferredInit]> = [];
  for (const [key, deferred] of initPromises.entries()) {
    const matches =
      deferred.serverId !== undefined ? deferred.serverId === serverId : key.startsWith(prefix);
    if (matches) matching.push([key, deferred]);
  }
  for (const [key, deferred] of matching) {
    if (deferred.timeoutId) {
      clearTimeout(deferred.timeoutId);
    }
    initPromises.delete(key);
    deferred.reject(error);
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
  onDeferred?: (deferred: DeferredInit) => void;
  isDiscarded?: (result: T) => boolean;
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
    deferred = createInitDeferred(key, input.direction, serverId);
    void deferred.promise.catch(() => undefined);
  }
  input.onDeferred?.(deferred);
  refreshAgentInitializationTimeout({ key, agentId, setAgentInitializing });
  setAgentInitializing(agentId, true);
  try {
    const result = await input.fetch();
    if (input.isDiscarded?.(result)) {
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
