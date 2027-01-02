import { afterEach, expect, it, vi } from "vitest";
import type { StorageValue } from "zustand/middleware";
import { deferWebPersistWrites } from "./deferred-web-persist-storage";

function fixture() {
  const page = new EventTarget();
  const writes = vi.fn<(name: string, value: StorageValue<number>) => void>();
  const remove = vi.fn<(name: string) => void>();
  const read = vi
    .fn<(name: string) => Promise<StorageValue<number> | null>>()
    .mockResolvedValue(null);
  const storage = deferWebPersistWrites(
    { setItem: writes, getItem: read, removeItem: remove },
    page,
  );
  return { storage, page, writes, remove, read };
}

afterEach(() => vi.useRealTimers());

it("coalesces changes and flushes the latest value on page exit", async () => {
  vi.useFakeTimers();
  const { storage, page, writes } = fixture();
  storage.setItem("layout", { state: 1 });
  storage.setItem("layout", { state: 2 });
  expect(writes).not.toHaveBeenCalled();

  page.dispatchEvent(new Event("pagehide"));
  expect(writes).toHaveBeenCalledExactlyOnceWith("layout", { state: 2 });
  await vi.runAllTimersAsync();
  expect(writes).toHaveBeenCalledTimes(1);
});

it("does not revive removed state or write while a pending read is hydrating", async () => {
  vi.useFakeTimers();
  const { storage, writes, remove, read } = fixture();
  storage.setItem("layout", { state: 1 });
  storage.removeItem("layout");
  expect(remove).toHaveBeenCalledExactlyOnceWith("layout");
  const hydration = storage.getItem("layout");
  storage.setItem("layout", { state: 2 });
  await hydration;
  await vi.runAllTimersAsync();
  expect(writes).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledExactlyOnceWith("layout");
  storage.setItem("layout", { state: 3 });
  await vi.runAllTimersAsync();
  expect(writes).toHaveBeenCalledExactlyOnceWith("layout", { state: 3 });
});

it("keeps only the latest pending state while a slow browser write commits", async () => {
  vi.useFakeTimers();
  const { page, read, remove } = fixture();
  let complete = () => {};
  const writes = vi
    .fn<(name: string, value: StorageValue<number>) => Promise<void>>()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    )
    .mockResolvedValue(undefined);
  const storage = deferWebPersistWrites(
    { setItem: writes, getItem: read, removeItem: remove },
    page,
  );

  storage.setItem("layout", { state: 1 });
  await vi.advanceTimersByTimeAsync(50);
  for (let state = 2; state <= 5; state++) {
    storage.setItem("layout", { state });
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(writes).toHaveBeenCalledExactlyOnceWith("layout", { state: 1 });
  complete();
  await vi.runAllTimersAsync();
  expect(writes.mock.calls).toEqual([
    ["layout", { state: 1 }],
    ["layout", { state: 5 }],
  ]);
});

it("initiates the latest pending snapshot on page exit during a slow write", async () => {
  vi.useFakeTimers();
  const { page, read, remove } = fixture();
  let complete = () => {};
  const writes = vi
    .fn<(name: string, value: StorageValue<number>) => Promise<void>>()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    )
    .mockResolvedValue(undefined);
  const storage = deferWebPersistWrites(
    { setItem: writes, getItem: read, removeItem: remove },
    page,
  );

  storage.setItem("layout", { state: 1 });
  await vi.advanceTimersByTimeAsync(50);
  storage.setItem("layout", { state: 2 });
  page.dispatchEvent(new Event("pagehide"));
  expect(writes).toHaveBeenLastCalledWith("layout", { state: 2 });
  complete();
  await vi.runAllTimersAsync();
  expect(writes).toHaveBeenCalledTimes(2);
});

it("waits for the active write before removing a snapshot", async () => {
  vi.useFakeTimers();
  const { page, read, remove } = fixture();
  const commit = Promise.withResolvers<void>();
  const writes = vi.fn(() => commit.promise);
  const storage = deferWebPersistWrites(
    { setItem: writes, getItem: read, removeItem: remove },
    page,
  );

  storage.setItem("layout", { state: 1 });
  await vi.advanceTimersByTimeAsync(50);
  storage.setItem("layout", { state: 2 });
  const removal = storage.removeItem("layout");
  expect(remove).not.toHaveBeenCalled();
  commit.resolve();
  await removal;
  await vi.runAllTimersAsync();
  expect(remove).toHaveBeenCalledExactlyOnceWith("layout");
  expect(writes).toHaveBeenCalledTimes(1);
});
