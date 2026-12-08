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
