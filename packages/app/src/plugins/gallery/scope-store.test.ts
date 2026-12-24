import { describe, expect, it } from "vitest";
import { createPluginScopeStore } from "./scope-store";

/** Storage that answers when the test says so. */
function heldStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  return {
    values,
    open,
    getItem: async (name: string) => {
      await opened;
      return values.get(name) ?? null;
    },
    setItem: async (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: async (name: string) => {
      values.delete(name);
    },
  };
}

function settled(store: ReturnType<typeof createPluginScopeStore>) {
  return expect.poll(() => store.getState().serverId);
}

async function savedChoice(serverId: string | null) {
  const storage = heldStorage();
  storage.open();
  const store = createPluginScopeStore(storage);
  await settled(store).toBe(null);
  store.setState({ serverId });
  await expect.poll(() => storage.values.size).toBe(1);
  return Object.fromEntries(storage.values);
}

describe("plugin host choice", () => {
  it("shows every host until one is chosen", async () => {
    const storage = heldStorage();
    const store = createPluginScopeStore(storage);
    expect(store.getState().serverId).toBeUndefined();
    storage.open();
    await settled(store).toBe(null);
  });

  it("remembers the last choice", async () => {
    const storage = heldStorage(await savedChoice("mac-mini"));
    storage.open();
    await settled(createPluginScopeStore(storage)).toBe("mac-mini");
  });

  it("keeps and saves a choice made before the last one was read", async () => {
    const storage = heldStorage(await savedChoice("mac-mini"));
    const store = createPluginScopeStore(storage);
    store.setState({ serverId: "workstation" });
    storage.open();
    await expect.poll(() => [...storage.values.values()].join()).toContain("workstation");
    expect(store.getState().serverId).toBe("workstation");
  });

  it("shows every host when the choice cannot be read", async () => {
    const storage = heldStorage();
    const store = createPluginScopeStore({
      ...storage,
      getItem: () => Promise.reject(new Error("unreadable")),
    });
    await settled(store).toBe(null);
  });
});
