// Runs electron-updater's real GitHub provider against a fake GitHub that
// publishes Stable releases and per-Nightly `v<version>` prereleases (pruned
// down to the newest 5 with tag deletion) the way the release workflows do.
// Covers both the readers shipped before Nightly and the readers this version
// configures.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import {
  type ClientRequest,
  createServer,
  type IncomingMessage,
  type RequestOptions,
  request as httpRequest,
} from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import {
  configureRequestOptions,
  configureRequestUrl,
  type DownloadOptions,
  HttpError,
  HttpExecutor,
} from "builder-util-runtime";
import { AppImageUpdater, AppUpdater } from "electron-updater";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listPrunedNightlyReleases } from "../../../../scripts/nightly-release.mjs";
import { configureAppUpdateFeed } from "./app-update-feed";
import type { AppReleaseChannel } from "./app-update-types";

const RELEASES_PATH = "/getpaseo/paseo/releases";
// GitHub's releases.atom lists this many of the newest releases and tags.
const ATOM_FEED_SIZE = 10;

interface FakeRelease {
  tag: string;
  prerelease: boolean;
  assets: Map<string, string>;
}

function manifest(version: string, fileName = `Paseo-${version}-arm64.zip`): string {
  return [
    `version: ${version}`,
    "files:",
    `  - url: ${fileName}`,
    "    sha512: c2hh",
    "    size: 1",
    `path: ${fileName}`,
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
        ["latest-mac.yml", manifest(version, `Paseo-${version}-arm64.zip`)],
        ["latest-linux.yml", manifest(version, "Paseo-x86_64.AppImage")],
        ["latest.yml", manifest(version, `Paseo-Setup-${version}.exe`)],
      ]),
    });
  }

  publishNightly(version: string, { prune = true }: { prune?: boolean } = {}): void {
    const assets = new Map([
      ["nightly-mac.yml", manifest(version, `Paseo-${version}-arm64.zip`)],
      ["nightly-linux.yml", manifest(version, "Paseo-x86_64.AppImage")],
      ["nightly.yml", manifest(version, `Paseo-Setup-${version}.exe`)],
    ]);
    this.releases.push({ tag: `v${version}`, prerelease: true, assets });
    if (prune) {
      this.pruneNightlies();
    }
  }

  private pruneNightlies(): void {
    // Exercise production pruning with its default retention limit so any change
    // to NIGHTLY_KEPT_RELEASES is verified against the 10-entry Atom feed here.
    const { publishedToDelete } = listPrunedNightlyReleases(
      this.releases.map((release) => ({
        tag_name: release.tag,
        draft: false,
        prerelease: release.prerelease,
      })),
    );
    const toRemove = new Set(
      publishedToDelete.map((release: { tag_name: string }) => release.tag_name),
    );
    for (let index = this.releases.length - 1; index >= 0; index -= 1) {
      if (toRemove.has(this.releases[index].tag)) {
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

class LoopbackHttpExecutor extends HttpExecutor<ClientRequest> {
  createRequest(
    options: RequestOptions,
    callback: (response: IncomingMessage) => void,
  ): ClientRequest {
    return httpRequest(options, callback);
  }

  async download(url: URL, destination: string, options: DownloadOptions): Promise<string> {
    return options.cancellationToken.createPromise((resolve, reject, onCancel) => {
      const requestOptions: RequestOptions = {
        headers: options.headers || undefined,
      };
      configureRequestUrl(url, requestOptions);
      configureRequestOptions(requestOptions);
      this.doDownload(
        requestOptions,
        {
          destination,
          options,
          onCancel,
          callback: (error: Error | null) => {
            if (error == null) {
              resolve(destination);
            } else {
              reject(error);
            }
          },
          responseHandler: null,
        },
        0,
      );
    });
  }
}

class HarnessUpdater extends AppUpdater {
  constructor(
    version: string,
    userDataPath: string,
    github: FakeGitHub,
    platform: NodeJS.Platform = "darwin",
  ) {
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
    Reflect.set(this, "_testOnlyOptions", { platform });
    Reflect.set(this, "httpExecutor", {
      request: async (options: { protocol: string; hostname: string; path: string }) =>
        github.respond(new URL(`${options.protocol}//${options.hostname}${options.path}`)),
    });
  }

  protected async doDownloadUpdate(downloadUpdateOptions: {
    updateInfoAndProvider: {
      info: unknown;
      provider: { resolveFiles(info: unknown): { url: URL }[] };
    };
  }): Promise<string[]> {
    const { info, provider } = downloadUpdateOptions.updateInfoAndProvider;
    return provider.resolveFiles(info).map((file) => file.url.href);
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

  it("resolves versioned Nightly download URLs across macOS, Linux, and Windows", async () => {
    const github = githubWithStableHistory();
    const version = "0.21.4-nightly.20261218.1";
    github.publishNightly(version);

    const expectedByPlatform: [NodeJS.Platform, string][] = [
      [
        "darwin",
        `https://github.com/getpaseo/paseo/releases/download/v${version}/Paseo-${version}-arm64.zip`,
      ],
      [
        "linux",
        `https://github.com/getpaseo/paseo/releases/download/v${version}/Paseo-x86_64.AppImage`,
      ],
      [
        "win32",
        `https://github.com/getpaseo/paseo/releases/download/v${version}/Paseo-Setup-${version}.exe`,
      ],
    ];

    for (const [platform, expectedUrl] of expectedByPlatform) {
      const updater = new HarnessUpdater("0.21.3", userDataPath, github, platform);
      configureAppUpdateFeed(updater, "nightly");
      const result = await updater.checkForUpdates();
      expect(result?.isUpdateAvailable).toBe(true);
      expect(result?.updateInfo.version).toBe(version);
      expect(await updater.downloadUpdate(result?.cancellationToken)).toEqual([expectedUrl]);
    }
  });

  it("downloads and SHA-512 verifies a versioned Nightly installer over HTTP", async () => {
    const version = "0.21.4-nightly.20261218.1";
    const tag = `v${version}`;
    const payload = Buffer.from("paseo-nightly-appimage-binary-payload-v1");
    const sha512 = createHash("sha512").update(payload).digest("base64");
    const nightlyLinuxYml = [
      `version: ${version}`,
      "files:",
      "  - url: Paseo-x86_64.AppImage",
      `    sha512: ${sha512}`,
      `    size: ${payload.byteLength}`,
      "path: Paseo-x86_64.AppImage",
      `sha512: ${sha512}`,
      "releaseDate: '2026-12-18T05:00:00.000Z'",
      "",
    ].join("\n");

    const requestedPaths: string[] = [];
    let servedPayload = payload;
    const server = createServer((req, res) => {
      const requestPath = req.url ?? "/";
      requestedPaths.push(requestPath);
      if (requestPath === `${RELEASES_PATH}.atom`) {
        const xml =
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<feed xmlns="http://www.w3.org/2005/Atom">' +
          `<entry><title>${tag}</title><link rel="alternate" type="text/html" href="http://127.0.0.1${RELEASES_PATH}/tag/${tag}"/><content>No content.</content></entry>` +
          `<entry><title>v0.21.3</title><link rel="alternate" type="text/html" href="http://127.0.0.1${RELEASES_PATH}/tag/v0.21.3"/><content>No content.</content></entry>` +
          "</feed>";
        res.writeHead(200, { "content-type": "application/atom+xml" });
        res.end(xml);
        return;
      }
      if (requestPath === `${RELEASES_PATH}/download/${tag}/nightly-linux.yml`) {
        res.writeHead(200, { "content-type": "text/yaml" });
        res.end(nightlyLinuxYml);
        return;
      }
      if (requestPath === `${RELEASES_PATH}/download/${tag}/Paseo-x86_64.AppImage`) {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(servedPayload.byteLength),
        });
        res.end(servedPayload);
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const downloadDir = await mkdtemp(path.join(os.tmpdir(), "paseo-nightly-download-"));
    const installedAppImage = path.join(downloadDir, "installed-Paseo-x86_64.AppImage");
    await writeFile(installedAppImage, "previous-stable-appimage");
    await writeFile(
      path.join(downloadDir, "app-update.yml"),
      "provider: github\nowner: getpaseo\nrepo: paseo\nupdaterCacheDirName: paseo-updater\n",
    );
    const previousAppImageEnv = process.env.APPIMAGE;
    process.env.APPIMAGE = installedAppImage;

    try {
      const updater = new AppImageUpdater(null, {
        version: "0.21.3",
        name: "Paseo",
        isPackaged: true,
        appUpdateConfigPath: path.join(downloadDir, "app-update.yml"),
        userDataPath: downloadDir,
        baseCachePath: downloadDir,
        whenReady: () => Promise.resolve(),
        relaunch: () => undefined,
        quit: () => undefined,
        onQuit: () => undefined,
      });
      updater.logger = null;
      updater.autoDownload = false;
      updater.disableDifferentialDownload = true;
      Reflect.set(updater, "_testOnlyOptions", { platform: "linux" });
      Reflect.set(updater, "httpExecutor", new LoopbackHttpExecutor());

      // Exercise configureAppUpdateFeed verbatim while routing GitHubProvider to loopback HTTP.
      const configuredOptions: unknown[] = [];
      const realSetFeedUrl = updater.setFeedURL.bind(updater);
      configureAppUpdateFeed(
        {
          setFeedURL(options) {
            configuredOptions.push(options);
            realSetFeedUrl({
              ...options,
              protocol: "http",
              host: `127.0.0.1:${port}`,
            });
          },
          set allowPrerelease(value: boolean) {
            updater.allowPrerelease = value;
          },
          get allowPrerelease() {
            return updater.allowPrerelease;
          },
          set channel(value: string | null) {
            updater.channel = value;
          },
          get channel() {
            return updater.channel;
          },
          set allowDowngrade(value: boolean) {
            updater.allowDowngrade = value;
          },
          get allowDowngrade() {
            return updater.allowDowngrade;
          },
        },
        "nightly",
      );

      expect(configuredOptions).toEqual([{ provider: "github", owner: "getpaseo", repo: "paseo" }]);
      const checkResult = await updater.checkForUpdates();
      expect(checkResult?.isUpdateAvailable).toBe(true);
      expect(checkResult?.updateInfo.version).toBe(version);

      const downloadedFiles = await updater.downloadUpdate(checkResult?.cancellationToken);
      expect(downloadedFiles).toHaveLength(1);
      expect(await readFile(downloadedFiles[0])).toEqual(payload);
      expect(requestedPaths).toEqual([
        `${RELEASES_PATH}.atom`,
        `${RELEASES_PATH}/download/${tag}/nightly-linux.yml`,
        `${RELEASES_PATH}/download/${tag}/Paseo-x86_64.AppImage`,
      ]);

      // Tampered payload bytes against the same manifest sha512 must be rejected.
      servedPayload = Buffer.from("tampered-nightly-appimage-binary-payload!");
      const tamperCheckDir = await mkdtemp(path.join(os.tmpdir(), "paseo-nightly-tamper-"));
      try {
        await writeFile(
          path.join(tamperCheckDir, "app-update.yml"),
          "provider: github\nowner: getpaseo\nrepo: paseo\nupdaterCacheDirName: paseo-updater\n",
        );
        const tamperUpdater = new AppImageUpdater(null, {
          version: "0.21.3",
          name: "Paseo",
          isPackaged: true,
          appUpdateConfigPath: path.join(tamperCheckDir, "app-update.yml"),
          userDataPath: tamperCheckDir,
          baseCachePath: tamperCheckDir,
          whenReady: () => Promise.resolve(),
          relaunch: () => undefined,
          quit: () => undefined,
          onQuit: () => undefined,
        });
        tamperUpdater.logger = null;
        tamperUpdater.autoDownload = false;
        tamperUpdater.disableDifferentialDownload = true;
        Reflect.set(tamperUpdater, "_testOnlyOptions", { platform: "linux" });
        Reflect.set(tamperUpdater, "httpExecutor", new LoopbackHttpExecutor());
        tamperUpdater.setFeedURL({
          provider: "github",
          owner: "getpaseo",
          repo: "paseo",
          protocol: "http",
          host: `127.0.0.1:${port}`,
        });
        tamperUpdater.allowPrerelease = true;
        tamperUpdater.channel = "nightly";
        tamperUpdater.allowDowngrade = false;
        const tamperCheck = await tamperUpdater.checkForUpdates();
        await expect(tamperUpdater.downloadUpdate(tamperCheck?.cancellationToken)).rejects.toThrow(
          /sha512 checksum mismatch/i,
        );
      } finally {
        await rm(tamperCheckDir, { recursive: true, force: true });
      }
    } finally {
      if (previousAppImageEnv === undefined) {
        delete process.env.APPIMAGE;
      } else {
        process.env.APPIMAGE = previousAppImageEnv;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(downloadDir, { recursive: true, force: true });
    }
  });
});
