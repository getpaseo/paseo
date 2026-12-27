import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import { createElectronOutputMute, isElectronOutputMuteSupported } from "./output-mute.electron";

describe("isElectronOutputMuteSupported", () => {
  it("supports macOS and Linux only", () => {
    expect(isElectronOutputMuteSupported("darwin")).toBe(true);
    expect(isElectronOutputMuteSupported("linux")).toBe(true);
    expect(isElectronOutputMuteSupported("win32")).toBe(false);
    expect(isElectronOutputMuteSupported(undefined)).toBe(false);
  });
});

describe("createElectronOutputMute", () => {
  it("coalesces rapid acquire->release in the same turn into zero IPC calls", async () => {
    const calls: Array<{ command: string; args: { muted: boolean } }> = [];
    const outputMute = createElectronOutputMute({
      getPlatform: () => "darwin",
      invoke: async (command, args) => {
        calls.push({ command, args });
      },
    });

    const lease = outputMute.acquire();
    await lease.release();
    expect(calls).toEqual([]);
  });

  it("tracks overlapping leases idempotently and awaits unmute settlement on last release", async () => {
    const calls: Array<{ command: string; args: { muted: boolean } }> = [];
    const unmuteStarted = createDeferred<void>();
    const finishUnmute = createDeferred<void>();
    const outputMute = createElectronOutputMute({
      getPlatform: () => "darwin",
      invoke: async (command, args) => {
        calls.push({ command, args });
        if (!args.muted) {
          unmuteStarted.resolve();
          await finishUnmute.promise;
        }
      },
    });

    expect(outputMute.isSupported).toBe(true);

    const leaseA = outputMute.acquire();
    const leaseB = outputMute.acquire();
    await Promise.resolve();
    expect(calls).toEqual([{ command: "set_output_mute_desired", args: { muted: true } }]);

    // Releasing leaseA twice is idempotent and does not unmute while leaseB is active.
    await leaseA.release();
    await leaseA.release();
    expect(calls).toEqual([{ command: "set_output_mute_desired", args: { muted: true } }]);

    // Releasing the last lease awaits async IPC settlement.
    let releaseSettled = false;
    const releasePromise = (async () => {
      await leaseB.release();
      releaseSettled = true;
    })();
    await unmuteStarted.promise;
    expect(releaseSettled).toBe(false);

    finishUnmute.resolve();
    await releasePromise;
    expect(releaseSettled).toBe(true);
    expect(calls).toEqual([
      { command: "set_output_mute_desired", args: { muted: true } },
      { command: "set_output_mute_desired", args: { muted: false } },
    ]);
  });

  it("bounds lease.release() settlement when IPC hangs", async () => {
    vi.useFakeTimers();
    try {
      const unmuteStarted = createDeferred<void>();
      const outputMute = createElectronOutputMute({
        getPlatform: () => "darwin",
        releaseTimeoutMs: 250,
        invoke: async (_command, args) => {
          if (!args.muted) {
            unmuteStarted.resolve();
            await new Promise<void>(() => {});
          }
        },
      });

      const lease = outputMute.acquire();
      await Promise.resolve();

      let settled = false;
      const releasePromise = (async () => {
        await lease.release();
        settled = true;
      })();
      await unmuteStarted.promise;
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(249);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await releasePromise;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("no-ops on Windows Electron", async () => {
    const calls: Array<{ command: string; args: { muted: boolean } }> = [];
    const outputMute = createElectronOutputMute({
      getPlatform: () => "win32",
      invoke: async (command, args) => {
        calls.push({ command, args });
      },
    });

    expect(outputMute.isSupported).toBe(false);
    const lease = outputMute.acquire();
    await lease.release();
    expect(calls).toEqual([]);
  });

  it("swallows invoke failures without spin-looping and allows subsequent leases to work", async () => {
    let shouldFail = true;
    const calls: boolean[] = [];
    const outputMute = createElectronOutputMute({
      getPlatform: () => "linux",
      invoke: async (_command, args) => {
        calls.push(args.muted);
        if (shouldFail) {
          throw new Error("IPC channel closed");
        }
      },
    });

    const first = outputMute.acquire();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual([true]);
    await expect(first.release()).resolves.toBeUndefined();
    expect(calls).toEqual([true]);

    shouldFail = false;
    const second = outputMute.acquire();
    await Promise.resolve();
    await second.release();
    expect(calls).toEqual([true, true, false]);
  });
});
