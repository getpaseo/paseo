import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  clearPaseoBrowserProfile,
  deleteBrowserProfilePartitionDirectory,
  getBrowserProfilePartition,
  getLegacyPaseoBrowserProfileSession,
  getPaseoBrowserProfileSession,
  getPaseoBrowserProfileSessions,
  isNamedBrowserProfileSlug,
  isPaseoBrowserProfilePartition,
  listBrowserPartitionDirectories,
  listDiskHostBrowserProxyPartitions,
  listPaseoBrowserProfileGuests,
  PASEO_BROWSER_PROFILE_PARTITION,
  pruneOrphanedBrowserProfilePartitions,
  readHostBrowserProxyPartitions,
  readLegacyPaseoBrowserIds,
} from "./browser-profile.js";
import { getHostBrowserProxyPartition } from "./browser-proxy/partition.js";

function createFakeSession() {
  return {
    clearStorageData: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    clearCache: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    clearAuthCache: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  };
}

describe("browser profile partition naming", () => {
  it("maps default and named slugs to persistent partitions", () => {
    expect(getBrowserProfilePartition("default")).toBe(PASEO_BROWSER_PROFILE_PARTITION);
    expect(getBrowserProfilePartition("work")).toBe("persist:paseo-profile-work");
    expect(isNamedBrowserProfileSlug("work")).toBe(true);
    expect(isNamedBrowserProfileSlug("default")).toBe(false);
    expect(isNamedBrowserProfileSlug("Work")).toBe(false);
    expect(isNamedBrowserProfileSlug("a--b")).toBe(false);
    expect(isPaseoBrowserProfilePartition(PASEO_BROWSER_PROFILE_PARTITION)).toBe(true);
    expect(isPaseoBrowserProfilePartition("persist:paseo-profile-work")).toBe(true);
    expect(isPaseoBrowserProfilePartition("persist:paseo-profile-default")).toBe(false);
    expect(isPaseoBrowserProfilePartition("persist:other")).toBe(false);
  });

  it("deletes a named profile partition directory and refuses default", async () => {
    const userData = await mkdtemp(path.join(os.tmpdir(), "paseo-partitions-"));
    try {
      const workDir = path.join(userData, "Partitions", "paseo-profile-work");
      const defaultDir = path.join(userData, "Partitions", "paseo-browser");
      await mkdir(workDir, { recursive: true });
      await mkdir(defaultDir, { recursive: true });
      await writeFile(path.join(workDir, "Cookies"), "alice");

      await deleteBrowserProfilePartitionDirectory(userData, "work");

      await expect(stat(workDir)).rejects.toThrow();
      expect((await stat(defaultDir)).isDirectory()).toBe(true);
      await expect(deleteBrowserProfilePartitionDirectory(userData, "default")).rejects.toThrow();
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
  it("scopes single-profile clearing to only that profile session", () => {
    const byPartition = new Map<string, ReturnType<typeof createFakeSession>>();
    const sessions = {
      fromPartition: vi.fn((partition: string) => {
        let existing = byPartition.get(partition);
        if (!existing) {
          existing = createFakeSession();
          byPartition.set(partition, existing);
        }
        return existing;
      }),
    };

    const directories = [
      "paseo-profile-work",
      "paseo-profile-customer",
      "paseo-browser-11111111-1111-4111-8111-111111111111",
    ];

    const workOnly = getPaseoBrowserProfileSessions(sessions, directories, { slug: "work" });
    expect(workOnly).toHaveLength(1);
    expect(sessions.fromPartition).toHaveBeenCalledWith("persist:paseo-profile-work");

    sessions.fromPartition.mockClear();
    const hostPartition = getHostBrowserProxyPartition("remote-host-1");
    const defaultWithHost = getPaseoBrowserProfileSessions(sessions, directories, {
      slug: "default",
      hostPartitions: [hostPartition],
    });
    expect(defaultWithHost).toHaveLength(3);
    expect(sessions.fromPartition.mock.calls.map(([p]) => p)).toEqual([
      PASEO_BROWSER_PROFILE_PARTITION,
      "persist:paseo-browser-11111111-1111-4111-8111-111111111111",
      hostPartition,
    ]);

    sessions.fromPartition.mockClear();
    const liveSession = createFakeSession();
    const all = getPaseoBrowserProfileSessions(sessions, directories, {
      hostPartitions: [hostPartition],
      liveSessions: [liveSession],
    });
    expect(all).toContain(liveSession);
    expect(sessions.fromPartition.mock.calls.map(([p]) => p)).toEqual([
      PASEO_BROWSER_PROFILE_PARTITION,
      "persist:paseo-profile-work",
      "persist:paseo-profile-customer",
      "persist:paseo-browser-11111111-1111-4111-8111-111111111111",
      hostPartition,
    ]);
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
  it("lists partition directories and host proxy partitions on disk", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "paseo-partitions-list-"));
    try {
      expect(await listBrowserPartitionDirectories(directory)).toEqual([]);
      expect(listDiskHostBrowserProxyPartitions(directory)).toEqual([]);

      const hostDir = getHostBrowserProxyPartition("remote-a").slice("persist:".length);
      for (const name of ["paseo-profile-work", hostDir, "unrelated"]) {
        await mkdir(path.join(directory, "Partitions", name), { recursive: true });
      }
      await writeFile(path.join(directory, "Partitions", "paseo-profile-file"), "");

      expect((await listBrowserPartitionDirectories(directory)).sort()).toEqual(
        ["paseo-profile-work", hostDir, "unrelated"].sort(),
      );
      expect(listDiskHostBrowserProxyPartitions(directory)).toEqual([`persist:${hostDir}`]);

      await mkdir(path.join(directory, "Partitions", "paseo-profile-orphaned"), {
        recursive: true,
      });
      const pruned = await pruneOrphanedBrowserProfilePartitions(directory, new Set(["work"]));
      expect(pruned).toEqual(["orphaned"]);
      expect((await listBrowserPartitionDirectories(directory)).sort()).toEqual(
        ["paseo-profile-work", hostDir, "unrelated"].sort(),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
