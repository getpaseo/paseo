import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getBrowserPartition, PASEO_BROWSER_PROFILE_PARTITION } from "./browser-partition.js";
import {
  clearPaseoBrowserProfile,
  deleteBrowserProfilePartitionDirectories,
  getLegacyPaseoBrowserProfileSession,
  getPaseoBrowserProfileSession,
  getPaseoBrowserProfileSessions,
  listBrowserPartitionDirectories,
  listPaseoBrowserProfileGuests,
  pruneOrphanedBrowserProfilePartitions,
  readHostBrowserProxyPartitions,
  readLegacyPaseoBrowserIds,
} from "./browser-profile.js";

function getHostBrowserProxyPartition(serverId: string, profileSlug = "default"): string {
  return getBrowserPartition({ kind: "host", serverId }, profileSlug);
}

function directoryOf(partition: string): string {
  return partition.slice("persist:".length);
}

function createFakeSession() {
  return {
    clearStorageData: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    clearCache: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    clearAuthCache: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  };
}

describe("browser profile partition directories", () => {
  it("deletes a named profile's local and host-proxied directories and refuses default", async () => {
    const userData = await mkdtemp(path.join(os.tmpdir(), "paseo-partitions-"));
    try {
      const partitions = (name: string) => path.join(userData, "Partitions", name);
      const workDir = partitions("paseo-profile-work");
      const hostWorkDir = partitions(directoryOf(getHostBrowserProxyPartition("remote-a", "work")));
      const otherHostWorkDir = partitions(
        directoryOf(getHostBrowserProxyPartition("remote-b", "work")),
      );
      const kept = [
        partitions("paseo-browser"),
        partitions(directoryOf(getHostBrowserProxyPartition("remote-a"))),
        partitions(directoryOf(getHostBrowserProxyPartition("remote-a", "customer"))),
        partitions("paseo-profile-customer"),
      ];
      for (const dir of [workDir, hostWorkDir, otherHostWorkDir, ...kept]) {
        await mkdir(dir, { recursive: true });
      }
      await writeFile(path.join(workDir, "Cookies"), "alice");
      await writeFile(path.join(hostWorkDir, "Cookies"), "alice-on-host");

      await deleteBrowserProfilePartitionDirectories(userData, "work");

      for (const dir of [workDir, hostWorkDir, otherHostWorkDir]) {
        await expect(stat(dir)).rejects.toThrow();
      }
      for (const dir of kept) {
        expect((await stat(dir)).isDirectory()).toBe(true);
      }
      await expect(deleteBrowserProfilePartitionDirectories(userData, "default")).rejects.toThrow();
    } finally {
      await rm(userData, { recursive: true, force: true });
    }
  });
});

describe("listPaseoBrowserProfileGuests", () => {
  it("selects only live browser webviews and popups attached to the target sessions", () => {
    const profileSession = {};
    const secondProfileSession = {};
    const appSession = {};
    const reload = vi.fn();

    const matchingWebview = {
      id: 1,
      session: profileSession,
      getType: () => "webview",
      isDestroyed: () => false,
      reload,
    };
    const matchingPopup = {
      id: 2,
      session: secondProfileSession,
      getType: () => "window",
      isDestroyed: () => false,
      reload,
    };
    const destroyedWebview = {
      id: 3,
      session: profileSession,
      getType: () => "webview",
      isDestroyed: () => true,
      reload,
    };
    const unrelatedWindow = {
      id: 4,
      session: appSession,
      getType: () => "window",
      isDestroyed: () => false,
      reload,
    };

    expect(
      listPaseoBrowserProfileGuests({
        profileSessions: [profileSession, secondProfileSession],
        webContents: [matchingWebview, matchingPopup, destroyedWebview, unrelatedWindow],
      }),
    ).toEqual([matchingWebview, matchingPopup]);
  });
});

describe("getPaseoBrowserProfileSessions", () => {
  function createSessions() {
    const byPartition = new Map<string, ReturnType<typeof createFakeSession>>();
    return {
      fromPartition: vi.fn((partition: string) => {
        let existing = byPartition.get(partition);
        if (!existing) {
          existing = createFakeSession();
          byPartition.set(partition, existing);
        }
        return existing;
      }),
    };
  }
  const openedPartitions = (sessions: ReturnType<typeof createSessions>) =>
    sessions.fromPartition.mock.calls.map(([partition]) => partition);

  const hostDefault = getHostBrowserProxyPartition("remote-host-1");
  const hostWork = getHostBrowserProxyPartition("remote-host-1", "work");
  const otherHostWork = getHostBrowserProxyPartition("remote-host-2", "work");
  const hostCustomer = getHostBrowserProxyPartition("remote-host-1", "customer");
  const legacy = "paseo-browser-11111111-1111-4111-8111-111111111111";
  const directories = [
    "paseo-profile-work",
    "paseo-profile-customer",
    legacy,
    directoryOf(hostDefault),
    directoryOf(otherHostWork),
    directoryOf(hostCustomer),
    "unrelated",
  ];

  it("clears a named profile across the local route and every host route", () => {
    const sessions = createSessions();
    const work = getPaseoBrowserProfileSessions(sessions, directories, {
      slug: "work",
      hostPartitions: [hostWork, hostDefault],
    });
    expect(work).toHaveLength(3);
    expect(openedPartitions(sessions)).toEqual([
      "persist:paseo-profile-work",
      otherHostWork,
      hostWork,
    ]);
  });

  it("clears Default across the local route, legacy tabs, and every host route", () => {
    const sessions = createSessions();
    const defaults = getPaseoBrowserProfileSessions(sessions, directories, {
      slug: "default",
      hostPartitions: [hostWork, getHostBrowserProxyPartition("remote-host-3")],
    });
    expect(defaults).toHaveLength(4);
    expect(openedPartitions(sessions)).toEqual([
      PASEO_BROWSER_PROFILE_PARTITION,
      `persist:${legacy}`,
      hostDefault,
      getHostBrowserProxyPartition("remote-host-3"),
    ]);
  });

  it("clears every profile and route, including live sessions, without a slug", () => {
    const sessions = createSessions();
    const liveSession = createFakeSession();
    const all = getPaseoBrowserProfileSessions(sessions, directories, {
      hostPartitions: [hostWork],
      liveSessions: [liveSession],
    });
    expect(all).toContain(liveSession);
    expect(openedPartitions(sessions)).toEqual([
      PASEO_BROWSER_PROFILE_PARTITION,
      "persist:paseo-profile-work",
      "persist:paseo-profile-customer",
      `persist:${legacy}`,
      hostDefault,
      otherHostWork,
      hostCustomer,
      hostWork,
    ]);
  });

  it("opens nothing for an invalid slug", () => {
    const sessions = createSessions();
    expect(getPaseoBrowserProfileSessions(sessions, directories, { slug: "Not Valid" })).toEqual(
      [],
    );
    expect(sessions.fromPartition).not.toHaveBeenCalled();
  });

  it("reads host proxy and legacy browser IDs safely", () => {
    expect(getPaseoBrowserProfileSession({ fromPartition: (p) => ({ p }) as never })).toEqual({
      p: PASEO_BROWSER_PROFILE_PARTITION,
    });
    expect(
      readLegacyPaseoBrowserIds([
        "11111111-1111-4111-8111-111111111111",
        "not-a-valid-id",
        "11111111-1111-4111-8111-111111111111",
      ]),
    ).toEqual(["11111111-1111-4111-8111-111111111111"]);
    const hostPartition = getHostBrowserProxyPartition("host-a");
    expect(readHostBrowserProxyPartitions(["host-a", hostPartition, ""])).toEqual([hostPartition]);
  });

  it("opens legacy tab sessions only when their directory exists on disk", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const fromPartition = vi.fn(() => createFakeSession());
    expect(getLegacyPaseoBrowserProfileSession({ fromPartition }, id, [])).toBeNull();
    expect(
      getLegacyPaseoBrowserProfileSession({ fromPartition }, id, [`paseo-browser-${id}`]),
    ).not.toBeNull();
  });
});

describe("clearPaseoBrowserProfile", () => {
  it("clears storage, cache, and auth cache before reloading live guests", async () => {
    const events: string[] = [];
    const profileSession = {
      clearStorageData: vi.fn(async () => {
        events.push("clearStorageData");
      }),
      clearCache: vi.fn(async () => {
        events.push("clearCache");
      }),
      clearAuthCache: vi.fn(async () => {
        events.push("clearAuthCache");
      }),
    };
    const guest = {
      id: 7,
      isDestroyed: () => false,
      reload: vi.fn(() => {
        events.push("reload");
      }),
    };

    await clearPaseoBrowserProfile({
      profileSessions: [profileSession],
      listGuests: () => [guest],
      logReloadError: vi.fn(),
    });

    expect(events.slice(0, 3).sort()).toEqual(["clearAuthCache", "clearCache", "clearStorageData"]);
    expect(events[3]).toBe("reload");
  });
});

describe("partition directory discovery", () => {
  it("lists partition directories and prunes orphaned profiles on every route", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "paseo-partitions-list-"));
    try {
      expect(await listBrowserPartitionDirectories(directory)).toEqual([]);

      const hostDefaultDir = directoryOf(getHostBrowserProxyPartition("remote-a"));
      const hostWorkDir = directoryOf(getHostBrowserProxyPartition("remote-a", "work"));
      const hostOrphanDir = directoryOf(getHostBrowserProxyPartition("remote-a", "orphaned"));
      for (const name of [
        "paseo-profile-work",
        "paseo-profile-orphaned",
        hostDefaultDir,
        hostWorkDir,
        hostOrphanDir,
        "unrelated",
      ]) {
        await mkdir(path.join(directory, "Partitions", name), { recursive: true });
      }
      await writeFile(path.join(directory, "Partitions", "paseo-profile-file"), "");

      const pruned = await pruneOrphanedBrowserProfilePartitions(directory, new Set(["work"]));
      expect(pruned).toEqual(["orphaned"]);
      expect((await listBrowserPartitionDirectories(directory)).sort()).toEqual(
        ["paseo-profile-work", hostDefaultDir, hostWorkDir, "unrelated"].sort(),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
