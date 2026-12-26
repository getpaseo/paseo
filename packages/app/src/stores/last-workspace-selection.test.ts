import { describe, expect, it } from "vitest";
import {
  flushDeferredPersistence,
  type DeferredPersistScheduler,
} from "@/storage/deferred-persist";
import {
  createLastWorkspaceSelectionStore,
  type ActiveWorkspaceSelection,
  type LastWorkspaceSelectionStorage,
} from "./last-workspace-selection";

class DelayedWorkspaceSelectionStorage implements LastWorkspaceSelectionStorage {
  private finishRead: (value: string | null) => void = () => {};
  private readonly pendingRead = new Promise<string | null>((resolve) => {
    this.finishRead = resolve;
  });
  private saved: string | null = null;

  read(): Promise<string | null> {
    return this.pendingRead;
  }

  async write(value: string): Promise<void> {
    this.saved = value;
  }

  async clear(): Promise<void> {
    this.saved = null;
  }

  finishHydrationWith(selection: ActiveWorkspaceSelection | null) {
    this.finishRead(selection ? JSON.stringify(selection) : null);
  }

  getSavedSelection(): ActiveWorkspaceSelection | null {
    if (!this.saved) return null;
    const parsed: unknown = JSON.parse(this.saved);
    if (!parsed || typeof parsed !== "object") return null;
    return this.saved ? JSON.parse(this.saved) : null;
  }
}

describe("last workspace selection", () => {
  it("hydrates the saved workspace selection", async () => {
    const storage = new DelayedWorkspaceSelectionStorage();
    const store = createLastWorkspaceSelectionStore(storage);
    const hydration = store.hydrate();

    storage.finishHydrationWith({ serverId: "server-saved", workspaceId: "workspace-saved" });
    await hydration;

    expect(store.getSelection()).toEqual({
      serverId: "server-saved",
      workspaceId: "workspace-saved",
    });
    expect(store.isHydrated()).toBe(true);
  });

  it("keeps a newer workspace selection when storage hydration finishes late", async () => {
    const storage = new DelayedWorkspaceSelectionStorage();
    const store = createLastWorkspaceSelectionStore(storage);
    const hydration = store.hydrate();

    store.remember({ serverId: "server-new", workspaceId: "workspace-new" });
    storage.finishHydrationWith({ serverId: "server-old", workspaceId: "workspace-old" });
    await hydration;

    expect(store.getSelection()).toEqual({
      serverId: "server-new",
      workspaceId: "workspace-new",
    });
    await store.flush();
    expect(storage.getSavedSelection()).toEqual({
      serverId: "server-new",
      workspaceId: "workspace-new",
    });
  });

  it("updates in-memory selection synchronously and coalesces rapid disk writes", async () => {
    let writes = 0;
    let saved: string | null = null;
    const storage: LastWorkspaceSelectionStorage = {
      read: async () => saved,
      write: async (value) => {
        writes += 1;
        saved = value;
      },
      clear: async () => {
        saved = null;
      },
    };
    const callbacks = new Set<() => void>();
    const scheduleWrite: DeferredPersistScheduler = (run) => {
      callbacks.add(run);
      return () => callbacks.delete(run);
    };
    const store = createLastWorkspaceSelectionStore(storage, { scheduleWrite });

    store.remember({ serverId: "host-a", workspaceId: "ws-1" });
    store.remember({ serverId: "host-a", workspaceId: "ws-2" });
    store.remember({ serverId: " host-b ", workspaceId: " ws-3 " });

    expect(store.getSelection()).toEqual({ serverId: "host-b", workspaceId: "ws-3" });
    expect(writes).toBe(0);

    await flushDeferredPersistence();

    expect(writes).toBe(1);
    expect(JSON.parse(saved ?? "null")).toEqual({ serverId: "host-b", workspaceId: "ws-3" });
  });
});
