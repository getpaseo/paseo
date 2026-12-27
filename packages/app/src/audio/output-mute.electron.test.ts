import { describe, expect, it } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import { createElectronOutputMute, isElectronOutputMuteSupported } from "./output-mute.electron";

function createLeaseHost(platform = "darwin") {
  const synced: string[][] = [];
  const waiters: Array<() => void> = [];
  let respond = async (): Promise<void> => {};
  const outputMute = createElectronOutputMute({
    getPlatform: () => platform,
    syncLeases: (leaseIds) => {
      synced.push(leaseIds);
      for (const wake of waiters.splice(0)) wake();
      return respond();
    },
  });
  return {
    outputMute,
    synced,
    respondWith: (next: () => Promise<void>) => {
      respond = next;
    },
    nextSync: () => new Promise<void>((resolve) => waiters.push(resolve)),
  };
}

describe("isElectronOutputMuteSupported", () => {
  it("supports macOS and Linux only", () => {
    expect(isElectronOutputMuteSupported("darwin")).toBe(true);
    expect(isElectronOutputMuteSupported("linux")).toBe(true);
    expect(isElectronOutputMuteSupported("win32")).toBe(false);
    expect(isElectronOutputMuteSupported(undefined)).toBe(false);
  });
});

describe("createElectronOutputMute", () => {
  it("syncs the window's whole lease set as overlapping panes acquire and release", async () => {
    const host = createLeaseHost();
    expect(host.outputMute.isSupported).toBe(true);

    let sync = host.nextSync();
    const first = host.outputMute.acquire();
    await sync;
    sync = host.nextSync();
    const second = host.outputMute.acquire();
    await sync;
    const [firstId, secondId] = host.synced[1];
    expect(firstId).not.toBe(secondId);
    expect(host.synced).toEqual([[firstId], [firstId, secondId]]);

    sync = host.nextSync();
    first.release();
    first.release();
    await sync;
    sync = host.nextSync();
    second.release();
    await sync;
    expect(host.synced.slice(2)).toEqual([[secondId], []]);
  });

  it("sends nothing for a lease released before it was synced", async () => {
    const host = createLeaseHost();
    host.outputMute.acquire().release();

    const sync = host.nextSync();
    host.outputMute.acquire();
    await sync;
    expect(host.synced).toHaveLength(1);
    expect(host.synced[0]).toHaveLength(1);
  });

  it("reports a release while the host is still muting", async () => {
    const host = createLeaseHost();
    host.respondWith(() => createDeferred<void>().promise);

    let sync = host.nextSync();
    const lease = host.outputMute.acquire();
    await sync;
    sync = host.nextSync();
    lease.release();
    host.outputMute.acquire().release();
    await sync;
    expect(host.synced.slice(1)).toEqual([[]]);
  });

  it("clears the host after a failed sync, so a mute that landed anyway is undone", async () => {
    const host = createLeaseHost("linux");
    host.respondWith(async () => {
      throw new Error("IPC channel closed");
    });

    let sync = host.nextSync();
    const lease = host.outputMute.acquire();
    await sync;
    sync = host.nextSync();
    lease.release();
    await sync;
    expect(host.synced[1]).toEqual([]);
  });

  it("no-ops on Windows Electron", async () => {
    const windows = createLeaseHost("win32");
    expect(windows.outputMute.isSupported).toBe(false);
    windows.outputMute.acquire().release();
    const leaked = windows.outputMute.acquire();
    await Promise.resolve();
    leaked.release();
    expect(windows.synced).toEqual([]);
  });
});
