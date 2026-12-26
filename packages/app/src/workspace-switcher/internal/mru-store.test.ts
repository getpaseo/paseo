import { describe, expect, it } from "vitest";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { createWorkspaceMruStore, type WorkspaceMruStorage } from "./mru-store";

class InMemoryWorkspaceMruStorage implements WorkspaceMruStorage {
  private finishRead: ((value: string | null) => void) | null = null;
  private pendingRead: Promise<string | null> | null = null;
  private saved: string | null;

  constructor(initial: string | null = null, options?: { delayed?: boolean }) {
    this.saved = initial;
    if (options?.delayed) {
      this.pendingRead = new Promise<string | null>((resolve) => {
        this.finishRead = resolve;
      });
    }
  }

  read(): Promise<string | null> {
    if (this.pendingRead) return this.pendingRead;
    return Promise.resolve(this.saved);
  }

  async write(value: string): Promise<void> {
    this.saved = value;
  }

  async clear(): Promise<void> {
    this.saved = null;
  }

  resolveDelayedRaw(raw: string | null) {
    this.finishRead?.(raw);
  }

  resolveDelayedRead(entries: ActiveWorkspaceSelection[] | null) {
    this.finishRead?.(entries ? JSON.stringify(entries) : null);
  }

  getSavedEntries(): ActiveWorkspaceSelection[] | null {
    if (!this.saved) return null;
    return JSON.parse(this.saved) as ActiveWorkspaceSelection[];
  }
}

describe("workspace MRU store", () => {
  it("records committed visits with most recent first and deduplicates", () => {
    const storage = new InMemoryWorkspaceMruStorage();
    const store = createWorkspaceMruStore(storage);

    store.recordVisit({ serverId: "host-a", workspaceId: "ws-1" });
    store.recordVisit({ serverId: "host-a", workspaceId: "ws-2" });
    store.recordVisit({ serverId: "host-b", workspaceId: "ws-1" });
    store.recordVisit({ serverId: "host-a", workspaceId: "ws-1" });

    expect(store.getOrder()).toEqual([
      { serverId: "host-a", workspaceId: "ws-1" },
      { serverId: "host-b", workspaceId: "ws-1" },
      { serverId: "host-a", workspaceId: "ws-2" },
    ]);
    expect(storage.getSavedEntries()).toEqual([
      { serverId: "host-a", workspaceId: "ws-1" },
      { serverId: "host-b", workspaceId: "ws-1" },
      { serverId: "host-a", workspaceId: "ws-2" },
    ]);
  });

  it("ignores repeated visits to the already-current workspace without notifying", () => {
    const storage = new InMemoryWorkspaceMruStorage();
    const store = createWorkspaceMruStore(storage);
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    store.recordVisit({ serverId: "host-a", workspaceId: "ws-1" });
    store.recordVisit({ serverId: "host-a", workspaceId: "ws-1" });

    expect(notifications).toBe(1);
    expect(store.getOrder()).toEqual([{ serverId: "host-a", workspaceId: "ws-1" }]);
  });

  it("merges visits recorded before hydration finishes ahead of persisted history", async () => {
    const storage = new InMemoryWorkspaceMruStorage(null, { delayed: true });
    const store = createWorkspaceMruStore(storage);
    const hydration = store.hydrate();

    store.recordVisit({ serverId: "host-a", workspaceId: "ws-live" });
    storage.resolveDelayedRead([
      { serverId: "host-a", workspaceId: "ws-old-1" },
      { serverId: "host-a", workspaceId: "ws-live" },
      { serverId: "host-a", workspaceId: "ws-old-2" },
    ]);
    await hydration;

    expect(store.isHydrated()).toBe(true);
    expect(store.getOrder()).toEqual([
      { serverId: "host-a", workspaceId: "ws-live" },
      { serverId: "host-a", workspaceId: "ws-old-1" },
      { serverId: "host-a", workspaceId: "ws-old-2" },
    ]);
    expect(storage.getSavedEntries()).toEqual([
      { serverId: "host-a", workspaceId: "ws-live" },
      { serverId: "host-a", workspaceId: "ws-old-1" },
      { serverId: "host-a", workspaceId: "ws-old-2" },
    ]);
  });

  it("clears corrupt persisted storage cleanly on hydrate", async () => {
    const storage = new InMemoryWorkspaceMruStorage("{not-valid-json");
    const store = createWorkspaceMruStore(storage);

    await store.hydrate();

    expect(store.getOrder()).toEqual([]);
    expect(storage.getSavedEntries()).toBeNull();
  });

  it("preserves a visit recorded during startup when delayed hydration reads corrupt storage", async () => {
    const storage = new InMemoryWorkspaceMruStorage(null, { delayed: true });
    const store = createWorkspaceMruStore(storage);
    const hydration = store.hydrate();

    store.recordVisit({ serverId: "host-a", workspaceId: "ws-live" });
    storage.resolveDelayedRaw("{corrupt-json");
    await hydration;

    expect(store.getOrder()).toEqual([{ serverId: "host-a", workspaceId: "ws-live" }]);
    expect(storage.getSavedEntries()).toEqual([{ serverId: "host-a", workspaceId: "ws-live" }]);
  });

  it("caps persisted visit history at maxEntries", () => {
    const storage = new InMemoryWorkspaceMruStorage();
    const store = createWorkspaceMruStore(storage, { maxEntries: 3 });

    store.recordVisit({ serverId: "h", workspaceId: "ws-1" });
    store.recordVisit({ serverId: "h", workspaceId: "ws-2" });
    store.recordVisit({ serverId: "h", workspaceId: "ws-3" });
    store.recordVisit({ serverId: "h", workspaceId: "ws-4" });

    expect(store.getOrder()).toEqual([
      { serverId: "h", workspaceId: "ws-4" },
      { serverId: "h", workspaceId: "ws-3" },
      { serverId: "h", workspaceId: "ws-2" },
    ]);
  });

  it("keeps plugin screen visits beside workspace visits, one entry per screen with its last params", async () => {
    const storage = new InMemoryWorkspaceMruStorage();
    const store = createWorkspaceMruStore(storage);

    store.recordVisit({ serverId: "host-a", workspaceId: "ws-1" });
    store.recordVisit({
      serverId: "host-a",
      pluginId: "notes",
      screenId: "note",
      params: { id: "1" },
    });
    store.recordVisit({ serverId: "host-a", workspaceId: "ws-2" });
    store.recordVisit({
      serverId: "host-a",
      pluginId: "notes",
      screenId: "note",
      params: { id: "2" },
    });

    expect(store.getOrder()).toEqual([
      { serverId: "host-a", pluginId: "notes", screenId: "note", params: { id: "2" } },
      { serverId: "host-a", workspaceId: "ws-2" },
      { serverId: "host-a", workspaceId: "ws-1" },
    ]);

    const reloaded = createWorkspaceMruStore(storage);
    await reloaded.hydrate();
    expect(reloaded.getOrder()).toEqual(store.getOrder());
  });
});
