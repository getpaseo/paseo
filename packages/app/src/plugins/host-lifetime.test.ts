import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPluginHostLifetimes, PLUGIN_HOST_RELEASE_GRACE_MS } from "./host-lifetime";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("keeps a host's plugins when its catalog sync unmounts and mounts again in one navigation", () => {
  const remove = vi.fn();
  const lifetimes = createPluginHostLifetimes({ remove });

  const first = lifetimes.retain("host-a");
  first();
  const second = lifetimes.retain("host-a");
  vi.advanceTimersByTime(PLUGIN_HOST_RELEASE_GRACE_MS * 2);

  expect(remove).not.toHaveBeenCalled();
  second();
});

it("removes a host's plugins once its last mount has been gone for the grace period", () => {
  const remove = vi.fn();
  const lifetimes = createPluginHostLifetimes({ remove });

  const release = lifetimes.retain("host-a");
  release();
  release();
  vi.advanceTimersByTime(PLUGIN_HOST_RELEASE_GRACE_MS - 1);
  expect(remove).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);

  expect(remove).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith("host-a");
});

it("tracks each host on its own", () => {
  const remove = vi.fn();
  const lifetimes = createPluginHostLifetimes({ remove });

  const a = lifetimes.retain("host-a");
  const b = lifetimes.retain("host-b");
  a();
  vi.advanceTimersByTime(PLUGIN_HOST_RELEASE_GRACE_MS);

  expect(remove.mock.calls).toEqual([["host-a"]]);
  b();
  vi.advanceTimersByTime(PLUGIN_HOST_RELEASE_GRACE_MS);
  expect(remove.mock.calls).toEqual([["host-a"], ["host-b"]]);
});
