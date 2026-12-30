import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { isWeb } from "@/constants/platform";

const STORAGE_PREFIX = "@paseo:hidden-project:";

interface ProjectVisibilityState {
  /** Null until this device's saved preferences have been read. */
  hiddenProjectKeys: ReadonlySet<string> | null;
  savingProjectKeys: ReadonlySet<string>;
  setProjectHidden: (key: string, hidden: boolean) => Promise<void>;
}

type ProjectVisibilityStorage = Pick<typeof AsyncStorage, "getAllKeys" | "setItem" | "removeItem">;

function withProjectKey(keys: ReadonlySet<string>, key: string, present: boolean) {
  if (keys.has(key) === present) return keys;
  const next = new Set(keys);
  if (present) next.add(key);
  else next.delete(key);
  return next;
}

export function createProjectVisibilityStore(storage: ProjectVisibilityStorage) {
  const store = create<ProjectVisibilityState>()((set, get) => ({
    hiddenProjectKeys: null,
    savingProjectKeys: new Set(),
    setProjectHidden: async (key, hidden) => {
      if (get().savingProjectKeys.has(key)) return;
      set((state) => ({ savingProjectKeys: withProjectKey(state.savingProjectKeys, key, true) }));
      try {
        await loaded;
        // Independent keys let two windows update different projects without overwriting each other.
        if (hidden) await storage.setItem(STORAGE_PREFIX + key, "1");
        else await storage.removeItem(STORAGE_PREFIX + key);
        set((state) => ({
          hiddenProjectKeys: withProjectKey(state.hiddenProjectKeys ?? new Set(), key, hidden),
        }));
      } finally {
        set((state) => ({
          savingProjectKeys: withProjectKey(state.savingProjectKeys, key, false),
        }));
      }
    },
  }));

  async function loadHiddenProjects() {
    try {
      const keys = await storage.getAllKeys();
      const hiddenProjectKeys = new Set(
        keys
          .filter((key) => key.startsWith(STORAGE_PREFIX))
          .map((key) => key.slice(STORAGE_PREFIX.length)),
      );
      store.setState({ hiddenProjectKeys });
    } catch (error) {
      console.warn("[project-visibility] Could not load the hidden projects", error);
      store.setState({ hiddenProjectKeys: new Set() });
    }
  }

  const loaded = loadHiddenProjects();
  return store;
}

export const useProjectVisibilityStore = createProjectVisibilityStore(AsyncStorage);

if (isWeb && typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (!event.key?.startsWith(STORAGE_PREFIX)) return;
    const key = event.key.slice(STORAGE_PREFIX.length);
    const hidden = window.localStorage.getItem(event.key) !== null;
    useProjectVisibilityStore.setState((state) => {
      if (state.hiddenProjectKeys === null) return state;
      const hiddenProjectKeys = withProjectKey(state.hiddenProjectKeys, key, hidden);
      return hiddenProjectKeys === state.hiddenProjectKeys ? state : { hiddenProjectKeys };
    });
  });
}
