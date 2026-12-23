import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import { useStore } from "zustand";
import { persist, type StateStorage } from "zustand/middleware";
import { createStore, type StoreApi } from "zustand/vanilla";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const STORAGE_KEY = "@paseo:plugin-scope";
const StoredPluginScopeSchema = z.strictObject({ serverId: z.string().nullable() });

interface PluginScopeState {
  /** The host Plugins shows, null for every host, undefined until the last choice is read. */
  serverId: string | null | undefined;
}

async function readOrNull(storage: StateStorage, name: string): Promise<string | null> {
  try {
    return await storage.getItem(name);
  } catch (error) {
    console.warn("[Plugins] Failed to read the last host", error);
    return null;
  }
}

/**
 * The host filter on Plugins, kept across visits. A choice made while the last one is still being
 * read wins, so opening Plugins for a host from Settings never lands on another host.
 */
export function createPluginScopeStore(storage: StateStorage): StoreApi<PluginScopeState> {
  const store: StoreApi<PluginScopeState> = createStore<PluginScopeState>()(
    persist((): PluginScopeState => ({ serverId: undefined }), {
      name: STORAGE_KEY,
      version: 1,
      storage: createValidatedPersistStorage(
        // The screen waits for the last choice, so storage that cannot be read counts as empty.
        {
          getItem: (name) => readOrNull(storage, name),
          setItem: (name, value) => storage.setItem(name, value),
          removeItem: (name) => storage.removeItem(name),
        },
        StoredPluginScopeSchema,
      ),
      partialize: ({ serverId }) => ({ serverId: serverId ?? null }),
      merge: (stored, current) => {
        if (current.serverId !== undefined) return current;
        const parsed = StoredPluginScopeSchema.safeParse(stored);
        return { serverId: parsed.success ? parsed.data.serverId : null };
      },
      // Storage ignores writes while it is being read, so a host chosen meanwhile is saved here.
      onRehydrateStorage: () => (state) => {
        if (state?.serverId) store.setState({ serverId: state.serverId });
      },
    }),
  );
  return store;
}

const pluginScopeStore = createPluginScopeStore(AsyncStorage);

export function useChosenPluginHost(): string | null | undefined {
  return useStore(pluginScopeStore, (state) => state.serverId);
}

/** Shows one host's plugins, or every host's for null. */
export function choosePluginHost(serverId: string | null): void {
  pluginScopeStore.setState({ serverId });
}
