import { expect, test, vi } from "vitest";
import { createProjectPlacementKey } from "@/projects/workspace-structure";
import { createProjectVisibilityStore } from "./project-visibility-store";

function createStorage() {
  const values = new Map<string, string>();
  return {
    async getAllKeys() {
      return [...values.keys()];
    },
    async setItem(key: string, value: string) {
      values.set(key, value);
    },
    async removeItem(key: string) {
      values.delete(key);
    },
  };
}

const local = createProjectPlacementKey("local", "prj_one");
const remote = createProjectPlacementKey("remote", "prj_one");

test("visibility defaults to shown and persists hide and show independently per host", async () => {
  const storage = createStorage();
  const first = createProjectVisibilityStore(storage);
  await vi.waitFor(() => expect(first.getState().hiddenProjectKeys).toEqual(new Set()));
  await first.getState().setProjectHidden(local, true);

  const reopened = createProjectVisibilityStore(storage);
  await vi.waitFor(() => expect(reopened.getState().hiddenProjectKeys).toEqual(new Set([local])));
  await reopened.getState().setProjectHidden(remote, true);
  await reopened.getState().setProjectHidden(local, false);

  const restored = createProjectVisibilityStore(storage);
  await vi.waitFor(() => expect(restored.getState().hiddenProjectKeys).toEqual(new Set([remote])));
});

test("independent windows can save project visibility without overwriting each other's changes", async () => {
  const storage = createStorage();
  const first = createProjectVisibilityStore(storage);
  const second = createProjectVisibilityStore(storage);
  await Promise.all([
    first.getState().setProjectHidden(local, true),
    second.getState().setProjectHidden(remote, true),
  ]);

  const reopened = createProjectVisibilityStore(storage);
  await vi.waitFor(() =>
    expect(reopened.getState().hiddenProjectKeys).toEqual(new Set([local, remote])),
  );
});

test("a failed write leaves visibility unchanged and can be retried", async () => {
  const storage = createStorage();
  const { setItem } = storage;
  let fail = true;
  const store = createProjectVisibilityStore({
    ...storage,
    async setItem(key, value) {
      if (fail) throw new Error("Storage unavailable");
      await setItem(key, value);
    },
  });

  await expect(store.getState().setProjectHidden(local, true)).rejects.toThrow(
    "Storage unavailable",
  );
  expect(store.getState().hiddenProjectKeys).toEqual(new Set());
  expect(store.getState().savingProjectKeys).toEqual(new Set());

  fail = false;
  await store.getState().setProjectHidden(local, true);
  expect(store.getState().hiddenProjectKeys).toEqual(new Set([local]));
});
