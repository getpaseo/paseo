import { describe, expect, it, vi } from "vitest";
import type { AgentFileExplorerState, ExplorerDirectory } from "@/stores/session-store";
import {
  flattenExplorerTree,
  refreshExplorerDirectories,
  restoreExpandedDirectories,
  showHiddenFilesAndRestoreExpandedDirectories,
  reconcileRestoredExpandedPaths,
} from "./tree";
import {
  DIRECTORY_LISTING_INVALIDATED,
  invalidateExplorerDirectoryListings,
  loadExplorerDirectory,
  reloadExplorerDirectoryBatch,
} from "./directory-listings";

function directory(path: string, names: string[]): ExplorerDirectory {
  return {
    path,
    entries: names.map((name) => ({
      path: `${path}/${name}`,
      name,
      kind: "file",
      size: 0,
      modifiedAt: "2026-01-01T00:00:00.000Z",
    })),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function explorer() {
  const updates: AgentFileExplorerState[] = [];
  const onMissingDirectories = vi.fn();
  let state: AgentFileExplorerState = {
    listingGeneration: 0,
    directories: new Map([[".", directory(".", ["docs"])]]),
    isLoading: false,
    lastError: null,
    pendingRequest: null,
    currentPath: ".",
    history: ["."],
    lastVisitedPath: ".",
    selectedEntryPath: null,
  };
  const updateState = (update: (state: AgentFileExplorerState) => AgentFileExplorerState) => {
    state = update(state);
    updates.push(state);
    return state;
  };
  return {
    updates,
    onMissingDirectories,
    state: () => state,
    load: (path: string, result: Promise<ExplorerDirectory>) =>
      loadExplorerDirectory({
        path,
        updateState,
        listDirectory: () => result,
        fallbackError: "Directory listing failed",
        options: { recordHistory: false, setCurrentPath: false },
      }),
    refresh: (retained: readonly string[]) =>
      invalidateExplorerDirectoryListings(updateState, retained),
    reload: (
      paths: readonly string[],
      listDirectory: (path: string) => Promise<ExplorerDirectory>,
    ) =>
      reloadExplorerDirectoryBatch({
        paths,
        listDirectory,
        onMissingDirectories,
        updateState,
        getState: () => state,
        fallbackError: "Directory listing failed",
      }),
  };
}

describe("directory listings across Refresh", () => {
  it.each(["before", "after"])(
    "reports a failed expansion %s another folder loads",
    async (order) => {
      const model = explorer();
      const docs = deferred<ExplorerDirectory>();
      const first = model.load("docs", docs.promise);
      const src = deferred<ExplorerDirectory>();
      const second = model.load("src", src.promise);
      if (order === "after") {
        src.resolve(directory("src", ["index.ts"]));
        await second;
      }
      docs.reject(new Error("Access denied"));
      await first;
      if (order === "before") {
        expect(model.state().pendingRequest?.path).toBe("src");
        src.resolve(directory("src", ["index.ts"]));
        await second;
      }
      expect(model.state().lastError).toBe("Access denied");
      expect(model.state().directories.has("src")).toBe(true);
    },
  );

  it("keeps a new expansion pending when the refresh root arrives", async () => {
    const model = explorer();
    const root = deferred<ExplorerDirectory>();
    const refresh = model.load(".", root.promise);
    const docs = deferred<ExplorerDirectory>();
    const expand = model.load("docs", docs.promise);
    root.resolve(directory(".", ["docs"]));
    await refresh;
    expect(model.state().pendingRequest?.path).toBe("docs");
    expect(model.state().isLoading).toBe(true);
    docs.resolve(directory("docs", []));
    await expand;
    expect(model.state().isLoading).toBe(false);
  });

  it("evicts a missing folder on Refresh without masking a sibling's access error", async () => {
    const model = explorer();
    await model.load("docs", Promise.resolve(directory("docs", ["guide.md"])));
    await model.reload(["docs", "private"], async (path) => {
      throw new Error(path === "docs" ? "ENOENT: no such file or directory" : "EACCES: denied");
    });

    expect(model.state().directories.has("docs")).toBe(false);
    expect(model.onMissingDirectories).toHaveBeenCalledWith(new Set(["docs"]));
    expect(model.state().lastError).toBe("EACCES: denied");
  });

  it("keeps an expansion error when a late refresh batch publishes", async () => {
    const model = explorer();
    const slow = deferred<ExplorerDirectory>();
    const batch = model.reload(["src"], () => slow.promise);
    await model.load("docs", Promise.reject(new Error("Access denied")));
    slow.resolve(directory("src", ["index.ts"]));
    await batch;
    expect(model.state().lastError).toBe("Access denied");
    expect(model.state().directories.has("src")).toBe(true);
  });

  it("does not restore a published error after Retry succeeds", async () => {
    vi.useFakeTimers();
    try {
      const model = explorer();
      const slow = deferred<ExplorerDirectory>();
      const batch = model.reload(["docs", "src"], (path) =>
        path === "docs" ? Promise.reject(new Error("Access denied")) : slow.promise,
      );
      await vi.advanceTimersByTimeAsync(16);
      expect(model.state().lastError).toBe("Access denied");

      await model.load(".", Promise.resolve(directory(".", ["docs", "src"])));
      expect(model.state().lastError).toBeNull();
      slow.resolve(directory("src", ["index.ts"]));
      await batch;
      expect(model.state().directories.has("src")).toBe(true);
      expect(model.state().lastError).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes ready folders together while a slow request is still pending", async () => {
    vi.useFakeTimers();
    try {
      const model = explorer();
      const slow = deferred<ExplorerDirectory>();
      const batch = model.reload(["slow", "docs", "src"], (path) =>
        path === "slow" ? slow.promise : Promise.resolve(directory(path, ["guide.md"])),
      );

      await vi.advanceTimersByTimeAsync(16);
      expect(model.updates).toHaveLength(1);
      expect(model.state().directories.has("src")).toBe(true);
      expect(model.state().directories.get("docs")?.entries[0]?.name).toBe("guide.md");
      expect(model.state().directories.has("slow")).toBe(false);

      slow.resolve(directory("slow", ["done.md"]));
      await batch;
      expect(model.state().directories.get("slow")?.entries[0]?.name).toBe("done.md");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a newer individual listing when the folder batch finishes", async () => {
    const model = explorer();
    const old = deferred<ExplorerDirectory>();
    const batch = model.reload(["docs", "src"], (path) =>
      path === "docs" ? old.promise : Promise.resolve(directory("src", ["index.ts"])),
    );
    const current = directory("docs", ["NEW.md"]);
    await model.load("docs", Promise.resolve(current));
    old.resolve(directory("docs", ["OLD.md"]));
    await batch;

    expect(model.state().directories.get("docs")).toBe(current);
    expect(model.state().directories.get("src")?.entries[0]?.name).toBe("index.ts");
  });

  it("refreshes every expanded folder across multiple waves of requests", async () => {
    const model = explorer();
    const paths = Array.from({ length: 20 }, (_, index) => `folder-${index}`);
    const list = async (path: string) => directory(path, ["fresh.md"]);
    await refreshExplorerDirectories({
      hasWorkspaceScope: true,
      expandedPaths: new Set(paths),
      showHiddenFiles: false,
      invalidateDirectoryListings: model.refresh,
      requestDirectoryListing: (path) => model.load(path, list(path)),
      reloadDirectoryBatch: (children) => model.reload(children, list),
    });

    const childUpdates = model.updates.filter((state) => state.directories.size > 1);
    expect(childUpdates).toHaveLength(1);
    expect(model.state().directories.get(".")?.entries[0]?.name).toBe("fresh.md");

    for (const path of paths) {
      expect(model.state().directories.get(path)?.entries[0]?.name).toBe("fresh.md");
    }
  });

  it("stops issuing queued requests after another refresh invalidates a batch", async () => {
    const model = explorer();
    const pending = deferred<ExplorerDirectory>();
    const listing = vi.fn(() => pending.promise);
    const paths = Array.from({ length: 100 }, (_, index) => `folder-${index}`);
    const batch = model.reload(paths, listing);

    expect(listing).toHaveBeenCalledTimes(8);
    model.refresh(["."]);
    pending.resolve(directory("old", ["OLD.md"]));
    await batch;

    expect(listing).toHaveBeenCalledTimes(8);
    expect(model.state().directories.has("old")).toBe(false);
  });

  it("ignores an earlier reply for a collapsed folder while the fresh root is loading", async () => {
    const model = explorer();
    const old = deferred<ExplorerDirectory>();
    const oldLoad = model.load("docs", old.promise);
    model.refresh(["."]);
    const fresh = deferred<ExplorerDirectory>();
    const freshLoad = model.load(".", fresh.promise);
    old.resolve(directory("docs", ["OLD.md"]));

    await expect(oldLoad).resolves.toBe(DIRECTORY_LISTING_INVALIDATED);
    expect(model.state().directories.has("docs")).toBe(false);
    expect(model.state().isLoading).toBe(true);
    expect(model.state().pendingRequest?.path).toBe(".");

    const root = directory(".", ["docs", "NEW.md"]);
    fresh.resolve(root);
    await expect(freshLoad).resolves.toEqual(root);
    expect(model.state().directories.get(".")).toEqual(root);
    expect(model.state().isLoading).toBe(false);
  });

  it("does not let a pre-refresh reply replace a newer listing of the same folder", async () => {
    const model = explorer();
    const old = deferred<ExplorerDirectory>();
    const oldLoad = model.load("docs", old.promise);
    model.refresh([".", "docs"]);
    const fresh = directory("docs", ["NEW.md"]);
    await model.load("docs", Promise.resolve(fresh));
    old.resolve(directory("docs", ["OLD.md"]));

    await expect(oldLoad).resolves.toBe(DIRECTORY_LISTING_INVALIDATED);
    expect(model.state().directories.get("docs")).toEqual(fresh);
  });

  it("ignores errors from requests invalidated by Refresh", async () => {
    const model = explorer();
    const old = deferred<ExplorerDirectory>();
    const oldLoad = model.load("docs", old.promise);
    model.refresh(["."]);
    const fresh = deferred<ExplorerDirectory>();
    const freshLoad = model.load(".", fresh.promise);
    old.reject(new Error("Old request failed"));

    await expect(oldLoad).resolves.toBe(DIRECTORY_LISTING_INVALIDATED);
    expect(model.state().lastError).toBeNull();
    expect(model.state().isLoading).toBe(true);
    fresh.resolve(directory(".", ["docs"]));
    await freshLoad;
  });

  it("keeps expanded listings visible and discards collapsed listings on Refresh", async () => {
    const model = explorer();
    const docs = directory("docs", ["guide.md"]);
    await model.load("docs", Promise.resolve(docs));
    await model.load("assets", Promise.resolve(directory("assets", ["logo.png"])));
    const root = model.state().directories.get(".");
    model.refresh([".", "docs", "uncached"]);

    expect(model.state().directories.size).toBe(2);
    expect(model.state().directories.get(".")).toBe(root);
    expect(model.state().directories.get("docs")).toBe(docs);
    expect(model.state().directories.has("uncached")).toBe(false);
    expect(model.state().directories.has("assets")).toBe(false);
    expect(model.state().currentPath).toBe(".");
    expect(model.state().history).toEqual(["."]);
  });
});

it.each([false, true])(
  "preserves saved expansion when Refresh invalidates restoration (hidden: %s)",
  async (hidden) => {
    const model = explorer();
    const folder = hidden ? ".hidden" : "docs";
    const root: ExplorerDirectory = {
      path: ".",
      entries: [
        {
          name: folder,
          path: folder,
          kind: "directory",
          size: 0,
          modifiedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    const saved = new Set([".", folder]);
    const pending = deferred<ExplorerDirectory>();
    const input = {
      rootDirectory: root,
      persistedExpandedPaths: saved,
      requestDirectoryListing: (path: string) => model.load(path, pending.promise),
    };
    const restoration = hidden
      ? showHiddenFilesAndRestoreExpandedDirectories({ ...input, showHiddenFiles: () => {} })
      : restoreExpandedDirectories({ ...input, showHiddenFiles: false });
    const fresh = directory(folder, ["NEW.md"]);
    await refreshExplorerDirectories({
      hasWorkspaceScope: true,
      expandedPaths: saved,
      showHiddenFiles: hidden,
      invalidateDirectoryListings: model.refresh,
      reloadDirectoryBatch: (paths) => model.reload(paths, async () => fresh),
      requestDirectoryListing: (path) =>
        model.load(path, Promise.resolve(path === "." ? root : fresh)),
    });
    pending.resolve(directory(folder, ["OLD.md"]));
    const restored = await restoration;
    const expanded = reconcileRestoredExpandedPaths({
      persistedExpandedPaths: saved,
      currentExpandedPaths: saved,
      restoredExpandedPaths: restored,
    });
    expect(model.state().directories.get(folder)).toEqual(fresh);
    expect(expanded).toEqual([".", folder]);
  },
);

it("reuses identical refreshed directory entries and publishes a metadata change", async () => {
  const root = directory(".", ["index.ts"]);
  const model = explorer();
  await model.load(".", Promise.resolve(root));

  await model.load(".", Promise.resolve(structuredClone(root)));
  expect(model.state().directories.get(".")?.entries).toBe(root.entries);

  const modifiedAt = "2026-02-01T00:00:00.000Z";
  const changed = { ...root, entries: [{ ...root.entries[0]!, modifiedAt }] };
  await model.load(".", Promise.resolve(changed));
  const stored = model.state().directories.get(".");
  expect(stored?.entries[0]?.modifiedAt).toBe(modifiedAt);
  expect(stored?.entries).not.toBe(root.entries);
});

it("reuses identical entries when a folder batch refreshes them", async () => {
  const docs = directory("docs", ["guide.md"]);
  const model = explorer();
  await model.load("docs", Promise.resolve(docs));

  await model.reload(["docs"], async () => structuredClone(docs));
  expect(model.state().directories.get("docs")?.entries).toBe(docs.entries);

  const changed = directory("docs", ["guide.md", "new.md"]);
  await model.reload(["docs"], async () => changed);
  expect(model.state().directories.get("docs")?.entries).toBe(changed.entries);
});

it("reorders a cached size sort when only a file size changes", async () => {
  const model = explorer();
  const root = directory(".", ["a", "b"]);
  const names = () =>
    flattenExplorerTree({
      directories: model.state().directories,
      expandedPaths: new Set<string>(),
      sortOption: "size",
      showHiddenFiles: true,
    }).map(({ entry }) => entry.name);
  await model.load(".", Promise.resolve(root));
  expect(names()).toEqual(["a", "b"]);
  const changed = { ...root, entries: [root.entries[0]!, { ...root.entries[1]!, size: 10 }] };
  await model.load(".", Promise.resolve(changed));
  expect(names()).toEqual(["b", "a"]);
});

it("preserves additional metadata received on refresh", async () => {
  const model = explorer();
  const root = directory(".", ["a"]);
  await model.load(".", Promise.resolve(root));
  const updated = { ...root.entries[0]!, executable: true };
  await model.load(".", Promise.resolve({ ...root, entries: [updated] }));
  expect(model.state().directories.get(".")?.entries).toEqual([updated]);
});
