// Runs electron-updater's real GitHub provider against a fake GitHub that
// publishes Stable releases and per-Nightly `v<version>` prereleases (pruned
// down to the newest 5 with tag deletion) the way the release workflows do.
// Covers both the readers shipped before Nightly and the readers this version
// configures.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { HttpError } from "builder-util-runtime";
import { AppUpdater } from "electron-updater";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { configureAppUpdateFeed } from "./app-update-feed";
import type { AppReleaseChannel } from "./app-update-types";

const RELEASES_PATH = "/getpaseo/paseo/releases";
// GitHub's releases.atom lists this many of the newest releases and tags.
const ATOM_FEED_SIZE = 10;
const NIGHTLY_KEPT_RELEASES = 5;

interface FakeRelease {
  tag: string;
  prerelease: boolean;
  assets: Map<string, string>;
}

function manifest(version: string): string {
  return [
    `version: ${version}`,
    "files:",
    `  - url: Paseo-${version}-arm64.zip`,
    "    sha512: c2hh",
    "    size: 1",
    `path: Paseo-${version}-arm64.zip`,
    "sha512: c2hh",
    "releaseDate: '2026-12-14T05:00:00.000Z'",
    "",
  ].join("\n");
}

class FakeGitHub {
  private readonly releases: FakeRelease[] = [];

  publishStable(version: string): void {
    this.releases.push({
      tag: `v${version}`,
      prerelease: false,
      assets: new Map([
        ["latest-mac.yml", manifest(version)],
        ["latest-linux.yml", manifest(version)],
        ["latest.yml", manifest(version)],
      ]),
    });
  }

  publishNightly(version: string, { prune = true }: { prune?: boolean } = {}): void {
    const assets = new Map([
      ["nightly-mac.yml", manifest(version)],
      ["nightly-linux.yml", manifest(version)],
      ["nightly.yml", manifest(version)],
    ]);
    this.releases.push({ tag: `v${version}`, prerelease: true, assets });
    if (prune) {
      this.pruneNightlies(NIGHTLY_KEPT_RELEASES);
    }
  }

  private pruneNightlies(keep: number): void {
    const nightlyIndices: number[] = [];
    for (let index = 0; index < this.releases.length; index += 1) {
      if (this.releases[index].prerelease && this.releases[index].tag.includes("-nightly.")) {
        nightlyIndices.push(index);
      }
    }
    const toRemove = new Set(nightlyIndices.slice(0, Math.max(0, nightlyIndices.length - keep)));
    for (let index = this.releases.length - 1; index >= 0; index -= 1) {
      if (toRemove.has(index)) {
        this.releases.splice(index, 1);
      }
    }
  }

  respond(url: URL): string {
    if (url.hostname !== "github.com") {
      throw new HttpError(404, `Unexpected host ${url.hostname}`);
    }
    if (url.pathname === `${RELEASES_PATH}.atom`) {
      return this.atomFeed();
    }
    if (url.pathname === `${RELEASES_PATH}/latest`) {
      const latest = this.releases.findLast((release) => !release.prerelease);
      return JSON.stringify({ tag_name: latest?.tag ?? null });
    }
    const download = new RegExp(`^${RELEASES_PATH}/download/([^/]+)/([^/]+)$`).exec(url.pathname);
    const asset = download
      ? this.releases.find((release) => release.tag === download[1])?.assets.get(download[2])
      : undefined;
    if (asset === undefined) {
      throw new HttpError(404, `Not Found: ${url.pathname}`);
    }
    return asset;
  }

  private atomFeed(): string {
    const entries = this.releases
      .slice(-ATOM_FEED_SIZE)
      .toReversed()
      .map(
        (release) =>
          `<entry><title>${release.tag}</title>` +
          `<link rel="alternate" type="text/html" href="https://github.com${RELEASES_PATH}/tag/${release.tag}"/>` +
          "<content>No content.</content></entry>",
      );
    return `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${entries.join("")}</feed>`;
  }
}

class HarnessUpdater extends AppUpdater {
  constructor(version: string, userDataPath: string, github: FakeGitHub) {
    super(null, {
      version,
      name: "Paseo",
      isPackaged: true,
      appUpdateConfigPath: path.join(userDataPath, "app-update.yml"),
      userDataPath,
      baseCachePath: userDataPath,
      whenReady: () => Promise.resolve(),
      relaunch: () => undefined,
      quit: () => undefined,
      onQuit: () => undefined,
    });
    this.logger = null;
    this.autoDownload = false;
    // electron-updater reads these two internals when it creates a provider.
    Reflect.set(this, "_testOnlyOptions", { platform: "darwin" });
    Reflect.set(this, "httpExecutor", {
      request: async (options: { protocol: string; hostname: string; path: string }) =>
        github.respond(new URL(`${options.protocol}//${options.hostname}${options.path}`)),
    });
  }

  protected doDownloadUpdate(): Promise<string[]> {
    throw new Error("The harness never downloads.");
  }

  quitAndInstall(): void {}
}

type Reader = (updater: HarnessUpdater) => void;

/** The configuration Paseo shipped before Nightly, reading app-update.yml's GitHub feed. */
function shippedReader(channel: "stable" | "beta"): Reader {
  return (updater) => {
    updater.setFeedURL({ provider: "github", owner: "getpaseo", repo: "paseo" });
    updater.allowPrerelease = channel === "beta";
    updater.channel = channel === "beta" ? "beta" : "latest";
    updater.allowDowngrade = false;
  };
}

/** The configuration ElectronAppUpdateRuntime applies in this version. */
function currentReader(channel: AppReleaseChannel): Reader {
  return (updater) => {
    configureAppUpdateFeed(updater, channel);
  };
}

let userDataPath = "";

beforeAll(async () => {
  userDataPath = await mkdtemp(path.join(os.tmpdir(), "paseo-update-feed-"));
});

afterAll(async () => {
  await rm(userDataPath, { recursive: true, force: true });
});

async function check(
  github: FakeGitHub,
  reader: Reader,
  installedVersion: string,
): Promise<string> {
  const updater = new HarnessUpdater(installedVersion, userDataPath, github);
  reader(updater);
  try {
    const result = await updater.checkForUpdates();
    if (!result) {
      return "inactive";
    }
    return result.isUpdateAvailable ? `update ${result.updateInfo.version}` : "up to date";
  } catch (error) {
    return `error ${(error as { code?: string }).code ?? (error as Error).message}`;
  }
}

function nightlyVersion(day: number): string {
  return `0.21.4-nightly.202612${String(day).padStart(2, "0")}.1`;
}

function githubWithStableHistory(): FakeGitHub {
  const github = new FakeGitHub();
  for (let patch = 0; patch <= 3; patch += 1) {
    github.publishStable(`0.21.${patch}`);
  }
  return github;
}

describe("updates across 30 pruned per-Nightly releases followed by a Stable", () => {
  it("keeps the shipped readers on Stable and the Nightly reader on the newest Nightly", async () => {
    const github = githubWithStableHistory();

    // Before the first Nightly publishes, Nightly reports no published versions.
    expect(await check(github, currentReader("nightly"), "0.21.3")).toBe(
      "error ERR_UPDATER_NO_PUBLISHED_VERSIONS",
    );

    for (let day = 1; day <= 30; day += 1) {
      github.publishNightly(nightlyVersion(day));

      expect(await check(github, shippedReader("stable"), "0.21.3")).toBe("up to date");
      expect(await check(github, shippedReader("beta"), "0.21.3")).toBe("up to date");
      expect(await check(github, currentReader("stable"), "0.21.3")).toBe("up to date");
      expect(await check(github, currentReader("nightly"), "0.21.3")).toBe(
        `update ${nightlyVersion(day)}`,
      );
      if (day > 1) {
        expect(await check(github, currentReader("nightly"), nightlyVersion(day - 1))).toBe(
          `update ${nightlyVersion(day)}`,
        );
      }
      // Switching back to Stable keeps the Nightly until a newer Stable ships.
      expect(await check(github, currentReader("stable"), nightlyVersion(day))).toBe("up to date");
    }

    // Upgrading from a long-pruned Nightly still resolves the newest Nightly cleanly.
    expect(await check(github, currentReader("nightly"), nightlyVersion(1))).toBe(
      `update ${nightlyVersion(30)}`,
    );

    github.publishStable("0.21.4");

    expect(await check(github, shippedReader("stable"), "0.21.3")).toBe("update 0.21.4");
    expect(await check(github, shippedReader("beta"), "0.21.3")).toBe("update 0.21.4");
    expect(await check(github, currentReader("stable"), "0.21.3")).toBe("update 0.21.4");
    expect(await check(github, currentReader("stable"), nightlyVersion(30))).toBe("update 0.21.4");
    // Until the next Nightly, the newest Nightly is older than the new Stable.
    expect(await check(github, currentReader("nightly"), "0.21.4")).toBe("up to date");

    github.publishNightly("0.21.5-nightly.20261231.1");
    expect(await check(github, currentReader("nightly"), "0.21.4")).toBe(
      "update 0.21.5-nightly.20261231.1",
    );
    expect(await check(github, shippedReader("beta"), "0.21.4")).toBe("up to date");
  });

  it("proves why pruning to 5 is required: unpruned Nightlies overflow releases.atom on day 10", async () => {
    const github = githubWithStableHistory();
    const results: string[] = [];
    for (let day = 1; day <= ATOM_FEED_SIZE; day += 1) {
      github.publishNightly(nightlyVersion(day), { prune: false });
      results.push(await check(github, shippedReader("beta"), "0.21.3"));
    }
    expect(results.slice(0, ATOM_FEED_SIZE - 1)).toEqual(
      Array(ATOM_FEED_SIZE - 1).fill("up to date"),
    );
    expect(results.at(-1)).toBe("error ERR_UPDATER_NO_PUBLISHED_VERSIONS");
  });

  it("orders a Nightly after the Stable it follows and before the next one", async () => {
    const github = githubWithStableHistory();
    github.publishNightly("0.21.4-nightly.20261214.2");

    expect(await check(github, currentReader("nightly"), "0.21.4-nightly.20261214.1")).toBe(
      "update 0.21.4-nightly.20261214.2",
    );
    expect(await check(github, currentReader("nightly"), "0.21.4-nightly.20261214.2")).toBe(
      "up to date",
    );
    // Opting into Nightly from a newer Stable never downgrades.
    expect(await check(github, currentReader("nightly"), "0.21.4")).toBe("up to date");
  });
});
