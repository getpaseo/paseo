import { useCallback, useEffect, useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginSidebarViewController } from "@getpaseo/plugin/client";
import { sidebarViewId } from "./catalog";

const key = "sidebar.view";

export interface SidebarViewStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export type SidebarViewSelectionState =
  | { status: "loading" }
  | { status: "error"; error: Error }
  | { status: "ready"; selection: string };

export interface SidebarViewSelectionSnapshot {
  state: SidebarViewSelectionState;
  pending: boolean;
  error: Error | null;
}

export interface SidebarViewSelectionStore {
  getSnapshot(): SidebarViewSelectionSnapshot;
  subscribe(listener: () => void): () => void;
  subscribeSelection(listener: () => void): () => void;
  load(): Promise<void>;
  reload(): void;
  setSelection(selection: string, beforeWrite?: () => void): Promise<void>;
  toggleSelection(target: string, beforeWrite?: () => void): Promise<void>;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function effectiveSelection(state: SidebarViewSelectionState): string | null {
  return state.status === "ready" ? state.selection : null;
}

export function createSidebarViewSelectionStore(
  storage: SidebarViewStorage = AsyncStorage,
): SidebarViewSelectionStore {
  let snapshot: SidebarViewSelectionSnapshot = {
    state: { status: "loading" },
    pending: false,
    error: null,
  };
  let loadPromise: Promise<void> | null = null;
  let writeGeneration = 0;
  let writeQueue: Promise<void> = Promise.resolve();
  let lastNotifiedSelection: string | null = null;
  const listeners = new Set<() => void>();
  const selectionListeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) {
      listener();
    }
    const nextSelection = effectiveSelection(snapshot.state);
    if (nextSelection !== lastNotifiedSelection) {
      lastNotifiedSelection = nextSelection;
      for (const listener of selectionListeners) {
        listener();
      }
    }
  }

  function load(): Promise<void> {
    if (snapshot.state.status === "ready" || snapshot.state.status === "error") {
      return Promise.resolve();
    }
    if (loadPromise) return loadPromise;
    const generation = writeGeneration;
    loadPromise = (async () => {
      try {
        const value = await storage.getItem(key);
        if (generation !== writeGeneration) return;
        snapshot = {
          ...snapshot,
          state: { status: "ready", selection: value ?? "default" },
        };
        notify();
      } catch (err) {
        if (generation !== writeGeneration) return;
        snapshot = {
          ...snapshot,
          state: { status: "error", error: toError(err) },
        };
        notify();
      } finally {
        loadPromise = null;
      }
    })();
    return loadPromise;
  }

  function reload(): void {
    writeGeneration++;
    loadPromise = null;
    snapshot = {
      state: { status: "loading" },
      pending: false,
      error: null,
    };
    notify();
    void load();
  }

  function commitSelection(
    nextForCurrent: (current: string | null) => string,
    beforeWrite?: () => void,
  ): Promise<void> {
    const task = writeQueue
      .catch(() => undefined)
      .then(async () => {
        await load();
        beforeWrite?.();
        const current = snapshot.state.status === "ready" ? snapshot.state.selection : null;
        const selection = nextForCurrent(current);
        if (
          snapshot.state.status === "ready" &&
          snapshot.state.selection === selection &&
          snapshot.error === null
        ) {
          return;
        }
        const generation = ++writeGeneration;
        snapshot = { ...snapshot, pending: true, error: null };
        notify();
        try {
          await storage.setItem(key, selection);
          if (generation === writeGeneration) {
            snapshot = {
              state: { status: "ready", selection },
              pending: false,
              error: null,
            };
          }
        } catch (err) {
          const error = toError(err);
          if (generation === writeGeneration) {
            snapshot = { ...snapshot, pending: false, error };
          }
          throw error;
        } finally {
          notify();
        }
      });
    writeQueue = task.catch(() => undefined);
    return task;
  }

  function setSelection(selection: string, beforeWrite?: () => void): Promise<void> {
    return commitSelection(() => selection, beforeWrite);
  }

  function toggleSelection(target: string, beforeWrite?: () => void): Promise<void> {
    return commitSelection((current) => (current === target ? "default" : target), beforeWrite);
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeSelection: (listener) => {
      selectionListeners.add(listener);
      return () => {
        selectionListeners.delete(listener);
      };
    },
    load,
    reload,
    setSelection,
    toggleSelection,
  };
}

export const defaultSidebarViewSelectionStore = createSidebarViewSelectionStore(AsyncStorage);

const customStores = new WeakMap<SidebarViewStorage, SidebarViewSelectionStore>();

function getStoreForStorage(storage: SidebarViewStorage): SidebarViewSelectionStore {
  if (storage === AsyncStorage) return defaultSidebarViewSelectionStore;
  let store = customStores.get(storage);
  if (!store) {
    store = createSidebarViewSelectionStore(storage);
    customStores.set(storage, store);
  }
  return store;
}

export function useSidebarViewSelection(storage: SidebarViewStorage = AsyncStorage) {
  const store = getStoreForStorage(storage);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  useEffect(() => {
    void store.load();
  }, [store]);

  const setSelection = useCallback(
    (selection: string) => {
      void store.setSelection(selection).catch(() => undefined);
    },
    [store],
  );

  return {
    state: snapshot.state,
    reload: store.reload,
    setSelection,
    pending: snapshot.pending,
    error: snapshot.error,
  };
}

export function createPluginSidebarViewController({
  serverId,
  pluginId,
  isOwnedViewId,
  isStopped,
  signal,
  store = defaultSidebarViewSelectionStore,
  trackCleanup,
}: {
  serverId: string;
  pluginId: string;
  isOwnedViewId: (viewId: string) => boolean;
  isStopped: () => boolean;
  signal?: AbortSignal;
  store?: SidebarViewSelectionStore;
  trackCleanup?: (cleanup: PluginCleanup) => PluginCleanup;
}): PluginSidebarViewController {
  function resolveKnownTarget(viewId: string): string | null {
    if (typeof viewId !== "string") return null;
    const normalized = viewId.trim();
    if (normalized === "default") return "default";
    if (!normalized || !isOwnedViewId(normalized)) return null;
    return sidebarViewId(serverId, pluginId, normalized);
  }

  function resolveTarget(viewId: string): string {
    if (typeof viewId !== "string") {
      throw new Error("Sidebar view id must be a string");
    }
    const target = resolveKnownTarget(viewId);
    if (!target) {
      throw new Error(`Sidebar view "${viewId}" is not registered by this plugin`);
    }
    return target;
  }

  function isActive(viewId: string): boolean {
    if (isStopped() || signal?.aborted) return false;
    const target = resolveKnownTarget(viewId);
    if (!target) return false;
    const { state } = store.getSnapshot();
    if (state.status === "loading") {
      void store.load();
      return false;
    }
    return state.status === "ready" && state.selection === target;
  }

  function assertActive(): void {
    if (isStopped() || signal?.aborted) {
      throw new Error("Plugin has stopped");
    }
  }

  async function select(viewId: string): Promise<void> {
    assertActive();
    const target = resolveTarget(viewId);
    await store.setSelection(target, assertActive);
  }

  async function selectDefault(): Promise<void> {
    await select("default");
  }

  async function toggle(viewId: string): Promise<void> {
    assertActive();
    const target = resolveTarget(viewId);
    await store.toggleSelection(target, assertActive);
  }

  function subscribe(listener: () => void): PluginCleanup {
    if (typeof listener !== "function") {
      throw new Error("sidebarView.subscribe takes a listener function");
    }
    if (isStopped() || signal?.aborted) return () => {};
    let active = true;
    const release = store.subscribeSelection(() => {
      if (!active || isStopped() || signal?.aborted) return;
      try {
        listener();
      } catch (error) {
        console.warn(`[Plugins] Sidebar view listener failed for ${pluginId}`, error);
      }
    });
    const stop = () => {
      if (!active) return;
      active = false;
      signal?.removeEventListener("abort", tracked);
      release();
    };
    const tracked = trackCleanup ? trackCleanup(stop) : stop;
    signal?.addEventListener("abort", tracked, { once: true });
    void store.load();
    return tracked;
  }

  return Object.freeze({
    isActive,
    select,
    selectDefault,
    toggle,
    subscribe,
  });
}
