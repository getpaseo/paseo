import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import {
  createWorkspaceLayoutOverflowStorage,
  WORKSPACE_LAYOUT_OVERFLOW_MARKER,
} from "./workspace-layout-overflow";

const storageKey = "workspace-layout-state";

function quotaLimitedStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) {
      if (value.length > 100) throw new DOMException("Storage is full", "QuotaExceededError");
      values.set(key, value);
    },
    removeItem: (key: string) => void values.delete(key),
  };
}

it("preserves normal saves and reads large snapshots after a fresh adapter opens", async () => {
  const local = quotaLimitedStorage();
  const indexed = new IDBFactory();
  const storage = createWorkspaceLayoutOverflowStorage(() => local, indexed);
  await storage.setItem(storageKey, "legacy");
  expect(local.getItem(storageKey)).toBe("legacy");

  const large = "x".repeat(101);
  await storage.setItem(storageKey, large);
  expect(local.getItem(storageKey)).toBe(WORKSPACE_LAYOUT_OVERFLOW_MARKER);

  const reopened = createWorkspaceLayoutOverflowStorage(() => local, indexed);
  await expect(reopened.getItem(storageKey)).resolves.toBe(large);
  await reopened.setItem(storageKey, "new");
  await expect(storage.getItem(storageKey)).resolves.toBe("new");

  await reopened.removeItem(storageKey);
  expect(local.getItem(storageKey)).toBeNull();
  await expect(storage.getItem(storageKey)).resolves.toBeNull();
});

it("keeps the previous local snapshot if IndexedDB is unavailable", async () => {
  const local = quotaLimitedStorage();
  const indexed = new IDBFactory();
  indexed.open = () => {
    throw new DOMException("Blocked", "SecurityError");
  };
  const storage = createWorkspaceLayoutOverflowStorage(() => local, indexed);
  await storage.setItem(storageKey, "previous");
  await expect(storage.setItem(storageKey, "x".repeat(101))).rejects.toHaveProperty(
    "name",
    "SecurityError",
  );
  await expect(storage.getItem(storageKey)).resolves.toBe("previous");
});

it("keeps the latest write and does not resurrect a snapshot removed during overflow", async () => {
  const local = quotaLimitedStorage();
  const storage = createWorkspaceLayoutOverflowStorage(() => local, new IDBFactory());
  const first = storage.setItem(storageKey, "a".repeat(101));
  const latest = "b".repeat(101);
  await Promise.all([first, storage.setItem(storageKey, latest)]);
  await expect(storage.getItem(storageKey)).resolves.toBe(latest);

  await storage.removeItem(storageKey);
  const pending = storage.setItem(storageKey, latest);
  await Promise.all([pending, storage.removeItem(storageKey)]);
  expect(local.getItem(storageKey)).toBeNull();
  await expect(storage.getItem(storageKey)).resolves.toBeNull();
});

it("does not publish a pending overflow after a newer local save restores the previous value", async () => {
  const local = quotaLimitedStorage();
  const indexed = new IDBFactory();
  const storage = createWorkspaceLayoutOverflowStorage(() => local, indexed);
  await storage.setItem(storageKey, "previous");
  const pending = storage.setItem(storageKey, "x".repeat(101));
  await Promise.all([pending, storage.setItem(storageKey, "previous")]);

  const reopened = createWorkspaceLayoutOverflowStorage(() => local, indexed);
  await expect(reopened.getItem(storageKey)).resolves.toBe("previous");
});
