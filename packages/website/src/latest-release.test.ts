import { describe, expect, it, vi } from "vitest";
import { getBlockingColdCache } from "./github-cache";
import {
  getLatestAndroidVersionFromReleases,
  selectStableRelease,
  type GitHubRelease,
} from "./latest-release";

function release({
  version,
  hasApk,
  prerelease = false,
}: {
  version: string;
  hasApk: boolean;
  prerelease?: boolean;
}): GitHubRelease {
  const tag = `v${version}`;
  return {
    tag_name: tag,
    assets: hasApk ? [{ name: `paseo-${tag}-android.apk` }] : [],
    prerelease,
    draft: false,
  };
}

function desktopRelease({
  version,
  prerelease = false,
  draft = false,
}: {
  version: string;
  prerelease?: boolean;
  draft?: boolean;
}): GitHubRelease {
  return {
    tag_name: `v${version}`,
    assets: [
      { name: `Paseo-${version}-arm64.dmg` },
      { name: "Paseo-x86_64.AppImage" },
      { name: `Paseo-Setup-${version}-x64.exe` },
      { name: `Paseo-Setup-${version}-arm64.exe` },
    ],
    prerelease,
    draft,
  };
}

describe("getLatestAndroidVersionFromReleases", () => {
  it("selects the latest stable release that contains an Android APK", () => {
    const releases = [
      release({ version: "0.1.109", hasApk: true, prerelease: true }),
      release({ version: "0.1.108", hasApk: false }),
      release({ version: "0.1.107", hasApk: true }),
    ];

    expect(getLatestAndroidVersionFromReleases(releases)).toBe("0.1.107");
  });
});

describe("selectStableRelease", () => {
  it("skips prereleases, drafts and releases whose desktop assets are still uploading", () => {
    const stable = selectStableRelease([
      desktopRelease({ version: "0.3.0-beta.1", prerelease: true }),
      desktopRelease({ version: "0.2.6", draft: true }),
      release({ version: "0.2.5", hasApk: true }),
      desktopRelease({ version: "0.2.4" }),
    ]);

    expect(stable.version).toBe("0.2.4");
    expect(stable.windowsArm64Asset).toBe("Paseo-Setup-0.2.4-arm64.exe");
  });
});

describe("getBlockingColdCache maxStaleMs", () => {
  it("synchronously revalidates expired entries so pruned Nightly URLs are not served", async () => {
    const store = new Map<string, string>();
    store.set(
      "channels",
      JSON.stringify({ fetchedAt: Date.now() - 2 * 60 * 60 * 1000, value: "stale-pruned" }),
    );
    const cache = {
      get: vi.fn(async (key: string) => {
        const raw = store.get(key);
        return raw ? JSON.parse(raw) : null;
      }),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
    } as unknown as KVNamespace;

    const value = await getBlockingColdCache({
      context: { cache, waitUntil: vi.fn() },
      key: "channels",
      isValue: (entry): entry is string => typeof entry === "string",
      fetchFresh: async () => "fresh-nightly",
      maxStaleMs: 60 * 60 * 1000,
    });

    expect(value).toBe("fresh-nightly");
    expect(cache.put).toHaveBeenCalledOnce();
  });

  it("falls back to the stale entry when synchronous revalidation fails", async () => {
    const cache = {
      get: vi.fn(async () => ({
        fetchedAt: Date.now() - 2 * 60 * 60 * 1000,
        value: "cached-fallback",
      })),
      put: vi.fn(),
    } as unknown as KVNamespace;

    const value = await getBlockingColdCache({
      context: { cache, waitUntil: vi.fn() },
      key: "channels",
      isValue: (entry): entry is string => typeof entry === "string",
      fetchFresh: async () => {
        throw new Error("github 503");
      },
      maxStaleMs: 60 * 60 * 1000,
    });

    expect(value).toBe("cached-fallback");
  });
});
