import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { publishNightlyRelease } from "./nightly-publish.mjs";
import {
  gpuiNightlyAssetNames,
  nightlyReleaseTag,
  platformHead,
  reconcileDraftReleases,
  serializeNightlyState,
} from "./nightly-release.mjs";

const REPO = "getpaseo/paseo";
const VERSION = "0.21.5-nightly.20261215.1";
const TAG = nightlyReleaseTag(VERSION);
const COMMIT = "1".repeat(40);
const AT = new Date("2026-12-15T23:30:00.000Z");

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function plannedEntry(version = VERSION, overrides = {}) {
  return {
    version,
    commit: COMMIT,
    createdAt: "2026-12-15T23:00:00.000Z",
    publishedAt: null,
    stable: { version: "0.21.4", tag: "v0.21.4" },
    previous: null,
    notes: {
      sinceNightly: null,
      sinceStable: [{ number: 123, title: "Add unified Nightly release" }],
    },
    platforms: {},
    ...overrides,
  };
}

function writeManifest(filePath, version, extra = "") {
  writeFileSync(filePath, `version: ${version}\n${extra}`);
}

function writeDesktopArtifact(dir, name, version = VERSION) {
  mkdirSync(dir, { recursive: true });
  if (name === "desktop-macos-arm64") {
    writeFileSync(path.join(dir, `Paseo-${version}-arm64.dmg`), "mac-arm64-dmg");
    writeManifest(path.join(dir, "nightly-mac.yml"), version, "minimumSystemVersion: 22.0.0\n");
  } else if (name === "desktop-macos-x64") {
    writeFileSync(path.join(dir, `Paseo-${version}-x64.dmg`), "mac-x64-dmg");
    writeManifest(path.join(dir, "nightly-mac.yml"), version, "minimumSystemVersion: 22.0.0\n");
  } else if (name === "desktop-windows") {
    writeFileSync(path.join(dir, `Paseo-Setup-${version}-x64.exe`), "win-x64-exe");
    writeFileSync(path.join(dir, `Paseo-Setup-${version}-arm64.exe`), "win-arm64-exe");
    writeManifest(path.join(dir, "nightly.yml"), version);
  } else if (name === "desktop-linux-arm64") {
    writeFileSync(path.join(dir, "Paseo-arm64.AppImage"), "linux-arm64-appimage");
    writeFileSync(path.join(dir, `Paseo-${version}-arm64.deb`), "linux-arm64-deb");
    writeFileSync(path.join(dir, `Paseo-${version}-aarch64.rpm`), "linux-arm64-rpm");
    writeManifest(path.join(dir, "nightly-linux-arm64.yml"), version);
  } else if (name === "desktop-linux-x64") {
    writeFileSync(path.join(dir, "Paseo-x86_64.AppImage"), "linux-appimage");
    writeFileSync(path.join(dir, `Paseo-${version}-amd64.deb`), "linux-deb");
    writeFileSync(path.join(dir, `Paseo-${version}-x86_64.rpm`), "linux-rpm");
    writeManifest(path.join(dir, "nightly-linux.yml"), version);
  } else if (name === "android-nightly-apk") {
    writeFileSync(path.join(dir, `Paseo-${version}-android.apk`), "android-apk");
  }
}

function writeGpuiFixtures(rootDir, { macContent = "gpui-mac", linuxContent = "gpui-linux" } = {}) {
  const macosDir = path.join(rootDir, "gpui-macos");
  const linuxDir = path.join(rootDir, "gpui-linux");
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(linuxDir, { recursive: true });

  writeFileSync(path.join(macosDir, "Paseo-GPUI-experimental-macos-arm64.dmg"), macContent);
  writeFileSync(
    path.join(macosDir, "SHA256SUMS-gpui-experimental-macos-arm64.txt"),
    `${sha256(macContent)}  Paseo-GPUI-experimental-macos-arm64.dmg\n`,
  );

  writeFileSync(path.join(linuxDir, "paseo-gpui-experimental-linux-x64.tar.gz"), linuxContent);
  writeFileSync(
    path.join(linuxDir, "SHA256SUMS-gpui-experimental-linux-x64.txt"),
    `${sha256(linuxContent)}  paseo-gpui-experimental-linux-x64.tar.gz\n`,
  );

  return { macosDir, linuxDir };
}

function applyPatchFields(args, targetRelease) {
  for (let i = 2; i < args.length; i += 1) {
    const flag = args[i];
    const raw = args[i + 1];
    if ((flag !== "-f" && flag !== "-F") || !raw) {
      continue;
    }
    const eq = raw.indexOf("=");
    const key = raw.slice(0, eq);
    const value = raw.slice(eq + 1);
    if (key === "draft" || key === "prerelease") {
      targetRelease[key] = value === "true";
    } else if (key === "body" && value.startsWith("@")) {
      targetRelease.body = readFileSync(value.slice(1), "utf8");
    } else {
      targetRelease[key] = value;
    }
  }
  targetRelease.html_url = `https://github.com/${REPO}/releases/tag/${targetRelease.tag_name}`;
}

function buildTargetAssetRecords(targetAssets, starterAssetNames) {
  return [...targetAssets.keys()].map((name, idx) => ({
    id: idx + 1,
    name,
    state: starterAssetNames.has(name) ? "starter" : "uploaded",
  }));
}

function handleFakeApiCall({
  args,
  targetRelease,
  targetAssets,
  releases,
  extraTagLookups,
  starterAssetNames,
  gitTagRefs,
  deletedDraftIds,
  deletedOrphanTags,
  failPatch,
}) {
  const endpoint = args[1];
  const methodIndex = args.indexOf("-X");
  const method = methodIndex === -1 ? "GET" : args[methodIndex + 1];

  if (method === "GET" && endpoint.startsWith(`repos/${REPO}/releases/tags/`)) {
    const requestedTag = endpoint.slice(`repos/${REPO}/releases/tags/`.length);
    if (extraTagLookups.has(requestedTag)) {
      return { status: 0, stdout: JSON.stringify(extraTagLookups.get(requestedTag)), stderr: "" };
    }
    const match = releases.find((release) => !release.draft && release.tag_name === requestedTag);
    return match
      ? { status: 0, stdout: JSON.stringify(match), stderr: "" }
      : { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
  }
  if (method === "GET" && endpoint === `repos/${REPO}/releases?per_page=100`) {
    const targetAssetRecords = buildTargetAssetRecords(targetAssets, starterAssetNames);
    const projected = releases.map((release) => ({
      ...release,
      assets: release === targetRelease ? targetAssetRecords : (release.assets ?? []),
    }));
    return { status: 0, stdout: JSON.stringify(projected), stderr: "" };
  }
  if (method === "GET" && endpoint === `repos/${REPO}/git/matching-refs/tags/v`) {
    return { status: 0, stdout: JSON.stringify(gitTagRefs), stderr: "" };
  }
  if (
    method === "GET" &&
    endpoint === `repos/${REPO}/releases/${targetRelease.id}/assets?per_page=100`
  ) {
    return {
      status: 0,
      stdout: JSON.stringify(buildTargetAssetRecords(targetAssets, starterAssetNames)),
      stderr: "",
    };
  }
  if (method === "PATCH" && endpoint === `repos/${REPO}/releases/${targetRelease.id}`) {
    if (failPatch) {
      return { status: 1, stdout: "", stderr: "HTTP 502 Bad Gateway" };
    }
    applyPatchFields(args, targetRelease);
    return { status: 0, stdout: JSON.stringify(targetRelease), stderr: "" };
  }
  if (method === "DELETE" && endpoint.startsWith(`repos/${REPO}/releases/`)) {
    deletedDraftIds.push(Number(endpoint.split("/").at(-1)));
    return { status: 0, stdout: "", stderr: "" };
  }
  if (method === "DELETE" && endpoint.startsWith(`repos/${REPO}/git/refs/tags/`)) {
    deletedOrphanTags.push(endpoint.slice(`repos/${REPO}/git/refs/tags/`.length));
    return { status: 0, stdout: "", stderr: "" };
  }
  return { status: 1, stdout: "", stderr: `Unexpected api call: ${args.join(" ")}` };
}

function handleFakeReleaseCommand({
  args,
  assetsByLookup,
  targetAssets,
  targetRelease,
  uploadedNames,
  editedNotes,
  prunedTags,
  checksumDownloadError,
  failUploadNames,
}) {
  const lookup = args[2];
  const bucket = assetsByLookup.get(lookup) ?? targetAssets;
  if (args[1] === "download") {
    const pattern = args[args.indexOf("--pattern") + 1];
    const dir = args[args.indexOf("--dir") + 1];
    if (checksumDownloadError && pattern.includes("SHA256SUMS")) {
      return { status: 1, stdout: "", stderr: checksumDownloadError };
    }
    if (!bucket.has(pattern)) {
      // Match real `gh release download --pattern` stderr on a missing asset.
      return { status: 1, stdout: "", stderr: "no assets match the file pattern" };
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, pattern), bucket.get(pattern));
    return { status: 0, stdout: "", stderr: "" };
  }
  if (args[1] === "upload") {
    const file = args[3];
    const name = path.basename(file);
    if (failUploadNames.has(name)) {
      return { status: 1, stdout: "", stderr: `simulated upload failure for ${name}` };
    }
    bucket.set(name, readFileSync(file, "utf8"));
    uploadedNames.push(name);
    return { status: 0, stdout: "", stderr: "" };
  }
  if (args[1] === "edit") {
    const body = readFileSync(args[args.indexOf("--notes-file") + 1], "utf8");
    targetRelease.body = body;
    editedNotes.push(body);
    return { status: 0, stdout: "", stderr: "" };
  }
  if (args[1] === "delete") {
    assert.ok(args.includes("--cleanup-tag"), "pruning must delete both release and git tag");
    prunedTags.push(args[2]);
    return { status: 0, stdout: "", stderr: "" };
  }
  return { status: 1, stdout: "", stderr: `Unexpected gh release call: ${args.join(" ")}` };
}

function createFakeGitHub({
  state,
  targetDraft = true,
  targetVersion = VERSION,
  initialTargetAssets = {},
  extraReleases = [],
  extraReleaseAssets = {},
  extraTagLookups = {},
  starterAssetNames = [],
  gitTagRefs = [],
  failPatch = false,
  checksumDownloadError = null,
  failUploadNames = [],
  availableArtifacts = [
    "desktop-macos-arm64",
    "desktop-macos-x64",
    "desktop-windows",
    "desktop-linux-arm64",
    "desktop-linux-x64",
    "android-nightly-apk",
  ],
} = {}) {
  const targetTag = nightlyReleaseTag(targetVersion);
  const targetLookup = targetDraft ? "untagged-draft-target" : targetTag;
  const targetAssets = new Map(Object.entries(initialTargetAssets));
  targetAssets.set("nightly.json", serializeNightlyState(state));

  const targetRelease = {
    id: 500,
    tag_name: targetTag,
    draft: targetDraft,
    prerelease: true,
    html_url: `https://github.com/${REPO}/releases/tag/${targetLookup}`,
    body: "",
  };

  const assetsByLookup = new Map([
    [targetLookup, targetAssets],
    [targetTag, targetAssets],
  ]);
  for (const [lookup, assetRecord] of Object.entries(extraReleaseAssets)) {
    assetsByLookup.set(lookup, new Map(Object.entries(assetRecord)));
  }

  const releases = [targetRelease, ...extraReleases];
  const deletedDraftIds = [];
  const deletedOrphanTags = [];
  const prunedTags = [];
  const uploadedNames = [];
  const editedNotes = [];
  const warnings = [];
  const logs = [];
  const artifactSet = new Set(availableArtifacts);
  const failUploadSet = new Set(failUploadNames);
  const extraTagLookupMap = new Map(Object.entries(extraTagLookups));
  const starterAssetSet = new Set(starterAssetNames);

  const runGh = (args) => {
    if (args[0] === "api") {
      return handleFakeApiCall({
        args,
        targetRelease,
        targetAssets,
        releases,
        extraTagLookups: extraTagLookupMap,
        starterAssetNames: starterAssetSet,
        gitTagRefs,
        deletedDraftIds,
        deletedOrphanTags,
        failPatch,
      });
    }
    if (args[0] === "run" && args[1] === "download") {
      const name = args[args.indexOf("--name") + 1];
      const dir = args[args.indexOf("--dir") + 1];
      if (!artifactSet.has(name)) {
        return { status: 1, stdout: "", stderr: "artifact not found" };
      }
      writeDesktopArtifact(dir, name, targetVersion);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "release") {
      return handleFakeReleaseCommand({
        args,
        assetsByLookup,
        targetAssets,
        targetRelease,
        uploadedNames,
        editedNotes,
        prunedTags,
        checksumDownloadError,
        failUploadNames: failUploadSet,
      });
    }
    return { status: 1, stdout: "", stderr: `Unexpected gh call: ${args.join(" ")}` };
  };

  return {
    targetRelease,
    targetAssets,
    assetsByLookup,
    deletedDraftIds,
    deletedOrphanTags,
    prunedTags,
    uploadedNames,
    editedNotes,
    warnings,
    logs,
    deps: {
      runGh,
      mergeMacManifest: async (arm64Path, _x64Path, outputPath) => {
        copyFileSync(arm64Path, outputPath);
      },
      validateManifest: async () => undefined,
      sleep: async () => undefined,
      now: () => AT,
      log: (msg) => logs.push(msg),
      warn: (msg) => warnings.push(msg),
      uploadAttempts: 1,
      uploadBackoffMs: 0,
    },
  };
}

test("publishes Electron + GPUI + Android atomically to v<version>, prunes beyond 5 with --cleanup-tag, and cleans stale drafts", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-"));
  try {
    const { macosDir, linuxDir } = writeGpuiFixtures(workDir);
    const extraReleases = [
      { id: 1, tag_name: "v0.21.4", draft: false, prerelease: false },
      { id: 2, tag_name: "v0.21.5-beta.1", draft: false, prerelease: true },
      { id: 3, tag_name: "v0.21.4-nightly.20261209.1", draft: true, prerelease: true },
      ...[10, 11, 12, 13, 14].map((day) => ({
        id: 100 + day,
        tag_name: `v0.21.4-nightly.202612${day}.1`,
        draft: false,
        prerelease: true,
      })),
    ];

    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [plannedEntry()] },
      extraReleases,
    });

    const result = await publishNightlyRelease(
      {
        repo: REPO,
        version: VERSION,
        commit: COMMIT,
        platforms: "macos windows linux npm android ios gpui-macos gpui-linux",
        desktopRunId: "101",
        androidRunId: "202",
        gpuiMacosDir: macosDir,
        gpuiMacosSigned: true,
        gpuiLinuxDir: linuxDir,
        npmResult: "success",
        iosResultJson: JSON.stringify({
          status: "available",
          appVersion: "0.999.0",
          buildNumber: "2026121501",
          approvedBuilds: ["2026121501"],
        }),
        workDir,
      },
      fake.deps,
    );

    assert.equal(result.promoted, true);
    assert.equal(fake.targetRelease.draft, false);
    assert.equal(fake.targetRelease.prerelease, true);
    assert.equal(fake.targetRelease.tag_name, TAG);
    assert.equal(fake.targetRelease.target_commitish, COMMIT);
    assert.equal(fake.targetRelease.make_latest, "false");

    // Uses unversioned AppImage filenames (no Paseo-nightly-* duplication).
    assert.ok(fake.targetAssets.has("Paseo-x86_64.AppImage"));
    assert.ok(fake.targetAssets.has("Paseo-arm64.AppImage"));
    assert.ok(!fake.targetAssets.has("Paseo-nightly-x86_64.AppImage"));
    assert.ok(!fake.targetAssets.has("Paseo-nightly-arm64.AppImage"));
    assert.ok(fake.targetAssets.has("nightly-mac.yml"));
    assert.ok(fake.targetAssets.has("nightly.yml"));
    assert.ok(fake.targetAssets.has("nightly-linux.yml"));
    assert.ok(fake.targetAssets.has("nightly-linux-arm64.yml"));
    assert.ok(fake.targetAssets.has(`Paseo-${VERSION}-android.apk`));

    const gpuiNames = gpuiNightlyAssetNames(VERSION);
    assert.ok(fake.targetAssets.has(gpuiNames.macos));
    assert.ok(fake.targetAssets.has(gpuiNames.linux));
    assert.ok(fake.targetAssets.has(gpuiNames.checksums));
    const gpuiSums = fake.targetAssets.get(gpuiNames.checksums);
    assert.ok(gpuiSums.includes(gpuiNames.macos));
    assert.ok(gpuiSums.includes(gpuiNames.linux));

    // Notes reflect GPUI assets and v<version> tag without rolling-release disclaimers.
    assert.ok(fake.targetRelease.body.includes(`**${TAG}**`));
    assert.ok(fake.targetRelease.body.includes(gpuiNames.macos));
    assert.ok(fake.targetRelease.body.includes(gpuiNames.linux));
    assert.doesNotMatch(fake.targetRelease.body, /Source code archives below are not this Nightly/);

    // Pruned 6th-oldest published Nightly with --cleanup-tag and deleted stale draft, keeping Stable/Beta.
    assert.deepEqual(fake.prunedTags, ["v0.21.4-nightly.20261210.1"]);
    assert.deepEqual(fake.deletedDraftIds, [3]);

    assert.equal(result.state.nightlies[0].publishedAt, AT.toISOString());
    assert.equal(platformHead(result.state, "gpui-macos")?.version, VERSION);
    assert.equal(platformHead(result.state, "gpui-linux")?.version, VERSION);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("keeps release as a draft and never prunes when a required Electron desktop platform fails", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-draft-"));
  try {
    const { macosDir, linuxDir } = writeGpuiFixtures(workDir);
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [plannedEntry()] },
      availableArtifacts: [
        "desktop-macos-arm64",
        "desktop-macos-x64",
        "desktop-linux-arm64",
        "desktop-linux-x64",
      ],
    });

    await assert.rejects(
      () =>
        publishNightlyRelease(
          {
            repo: REPO,
            version: VERSION,
            commit: COMMIT,
            platforms: "macos windows linux npm gpui-macos gpui-linux",
            desktopRunId: "101",
            gpuiMacosDir: macosDir,
            gpuiMacosSigned: true,
            gpuiLinuxDir: linuxDir,
            npmResult: "success",
            workDir,
          },
          fake.deps,
        ),
      /Electron desktop builds incomplete.*missing: windows.*stays a draft/,
    );

    assert.equal(fake.targetRelease.draft, true);
    assert.deepEqual(fake.prunedTags, []);
    // Draft keeps already-uploaded macOS, Linux, and GPUI assets + stagedPlatforms for retry.
    assert.ok(fake.targetAssets.has("nightly-mac.yml"));
    assert.ok(fake.targetAssets.has("nightly-linux.yml"));
    assert.ok(fake.targetAssets.has("nightly-linux-arm64.yml"));
    assert.ok(!fake.targetAssets.has("nightly.yml"));
    const savedState = JSON.parse(fake.targetAssets.get("nightly.json"));
    assert.equal(savedState.nightlies[0].publishedAt, null);
    assert.deepEqual(savedState.nightlies[0].stagedPlatforms.sort(), [
      "gpui-linux",
      "gpui-macos",
      "linux",
      "macos",
    ]);
    assert.ok(savedState.nightlies[0].platforms.npm);
    assert.equal(savedState.nightlies[0].platforms.macos, undefined);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("keeps release as a draft when Linux arm64 artifact is missing", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-linux-arm64-"));
  try {
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [plannedEntry()] },
      availableArtifacts: [
        "desktop-macos-arm64",
        "desktop-macos-x64",
        "desktop-windows",
        "desktop-linux-x64",
      ],
    });

    await assert.rejects(
      () =>
        publishNightlyRelease(
          {
            repo: REPO,
            version: VERSION,
            commit: COMMIT,
            platforms: "macos windows linux",
            desktopRunId: "101",
            workDir,
          },
          fake.deps,
        ),
      /Electron desktop builds incomplete.*missing: linux.*stays a draft/,
    );

    assert.equal(fake.targetRelease.draft, true);
    assert.ok(!fake.targetAssets.has("nightly-linux.yml"));
    assert.ok(!fake.targetAssets.has("nightly-linux-arm64.yml"));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("unsigned macOS GPUI and failed Linux GPUI never block Electron Nightly promotion", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-nogpui-"));
  try {
    const { macosDir } = writeGpuiFixtures(workDir);
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [plannedEntry()] },
      availableArtifacts: [
        "desktop-macos-arm64",
        "desktop-macos-x64",
        "desktop-windows",
        "desktop-linux-arm64",
        "desktop-linux-x64",
      ],
    });

    const result = await publishNightlyRelease(
      {
        repo: REPO,
        version: VERSION,
        commit: COMMIT,
        platforms: "macos windows linux gpui-macos gpui-linux",
        desktopRunId: "101",
        gpuiMacosDir: macosDir,
        gpuiMacosSigned: false,
        gpuiLinuxDir: path.join(workDir, "missing-linux"),
        workDir,
      },
      fake.deps,
    );

    assert.equal(result.promoted, true);
    assert.equal(fake.targetRelease.draft, false);
    const gpuiNames = gpuiNightlyAssetNames(VERSION);
    assert.ok(!fake.targetAssets.has(gpuiNames.macos));
    assert.ok(!fake.targetAssets.has(gpuiNames.linux));
    assert.ok(!fake.targetAssets.has(gpuiNames.checksums));
    assert.match(
      fake.targetRelease.body,
      /GPUI Native \(`NATIVE-EXPERIMENTAL`\) builds were not included in this Nightly\./,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("retrying GPUI Linux on an already-published Nightly merges checksums with existing GPUI macOS", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-retry-gpui-"));
  try {
    const { linuxDir } = writeGpuiFixtures(workDir, { linuxContent: "linux-retry-bytes" });
    const gpuiNames = gpuiNightlyAssetNames(VERSION);
    const macHash = sha256("already-published-mac");
    const entry = plannedEntry(VERSION, {
      publishedAt: AT.toISOString(),
      platforms: {
        macos: { availableAt: AT.toISOString() },
        windows: { availableAt: AT.toISOString() },
        linux: { availableAt: AT.toISOString() },
        "gpui-macos": { availableAt: AT.toISOString() },
      },
    });
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [entry] },
      targetDraft: false,
      initialTargetAssets: {
        [gpuiNames.macos]: "already-published-mac",
        [gpuiNames.checksums]: `${macHash}  ${gpuiNames.macos}\n`,
      },
    });

    const result = await publishNightlyRelease(
      {
        repo: REPO,
        version: VERSION,
        commit: COMMIT,
        platforms: "gpui-linux",
        gpuiLinuxDir: linuxDir,
        workDir,
      },
      fake.deps,
    );

    assert.equal(result.promoted, false);
    const sums = fake.targetAssets.get(gpuiNames.checksums);
    assert.ok(sums.includes(`${macHash}  ${gpuiNames.macos}`));
    assert.ok(sums.includes(`${sha256("linux-retry-bytes")}  ${gpuiNames.linux}`));
    assert.equal(fake.editedNotes.length, 1);
    assert.ok(fake.editedNotes[0].includes(gpuiNames.linux));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("quiet-day iOS backfill updates nightly.json and notes on the target published Nightly release", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-backfill-"));
  try {
    const entry = plannedEntry(VERSION, {
      publishedAt: "2026-12-14T23:30:00.000Z",
      platforms: {
        macos: { availableAt: "2026-12-14T23:30:00.000Z" },
        windows: { availableAt: "2026-12-14T23:30:00.000Z" },
        linux: { availableAt: "2026-12-14T23:30:00.000Z" },
      },
      pendingPlatforms: {
        ios: {
          appVersion: "0.999.0",
          buildNumber: "2026121401",
          submittedAt: "2026-12-14T23:25:00.000Z",
        },
      },
    });
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [entry] },
      targetDraft: false,
    });

    const result = await publishNightlyRelease(
      {
        repo: REPO,
        version: "",
        targetVersion: VERSION,
        platforms: "",
        iosResultJson: JSON.stringify({
          status: "checked",
          appVersion: "0.999.0",
          approvedBuilds: ["2026121401"],
        }),
        workDir,
      },
      fake.deps,
    );

    assert.equal(result.promoted, false);
    assert.equal(platformHead(result.state, "ios")?.version, VERSION);
    assert.equal(result.state.nightlies[0].pendingPlatforms, undefined);
    assert.equal(fake.editedNotes.length, 1);
    assert.match(fake.editedNotes[0], /\| iOS \| 0\.21\.5-nightly\.20261215\.1 \|/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("failed promotion PATCH keeps the release a draft and reconciles back to unpublished on read", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-fail-patch-"));
  try {
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [plannedEntry()] },
      failPatch: true,
    });

    await assert.rejects(
      () =>
        publishNightlyRelease(
          {
            repo: REPO,
            version: VERSION,
            commit: COMMIT,
            platforms: "macos windows linux",
            desktopRunId: "1001",
            workDir,
          },
          fake.deps,
        ),
      /Promoting Nightly prerelease/,
    );

    assert.equal(fake.targetRelease.draft, true);
    const persisted = JSON.parse(fake.targetAssets.get("nightly.json"));
    const reconciled = reconcileDraftReleases(persisted, [fake.targetRelease]);
    assert.equal(reconciled.nightlies[0].publishedAt, null);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("transient GPUI checksum read failure skips upload instead of clobbering sibling checksums", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-gpui-503-"));
  try {
    const { linuxDir } = writeGpuiFixtures(workDir, { linuxContent: "linux-retry" });
    const gpuiNames = gpuiNightlyAssetNames(VERSION);
    const macHash = sha256("existing-mac");
    const entry = plannedEntry(VERSION, {
      publishedAt: AT.toISOString(),
      platforms: {
        macos: { availableAt: AT.toISOString() },
        windows: { availableAt: AT.toISOString() },
        linux: { availableAt: AT.toISOString() },
        "gpui-macos": { availableAt: AT.toISOString() },
      },
    });
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [entry] },
      targetDraft: false,
      initialTargetAssets: {
        [gpuiNames.macos]: "existing-mac",
        [gpuiNames.checksums]: `${macHash}  ${gpuiNames.macos}\n`,
      },
      checksumDownloadError: "HTTP 503 Service Unavailable",
    });

    const result = await publishNightlyRelease(
      {
        repo: REPO,
        version: VERSION,
        commit: COMMIT,
        platforms: "gpui-linux",
        gpuiLinuxDir: linuxDir,
        workDir,
      },
      fake.deps,
    );

    assert.equal(result.state.nightlies[0].platforms["gpui-linux"], undefined);
    assert.equal(fake.targetAssets.get(gpuiNames.checksums), `${macHash}  ${gpuiNames.macos}\n`);
    assert.ok(fake.warnings.some((w) => w.includes("avoid overwriting sibling checksums")));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("missing GPUI or Android checksums prevent those optional platforms from being marked published", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-missing-sums-"));
  try {
    const { macosDir, linuxDir } = writeGpuiFixtures(workDir);
    const gpuiNames = gpuiNightlyAssetNames(VERSION);
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [plannedEntry()] },
      failUploadNames: [gpuiNames.checksums, `SHA256SUMS-${VERSION}-android.txt`],
    });

    const result = await publishNightlyRelease(
      {
        repo: REPO,
        version: VERSION,
        commit: COMMIT,
        platforms: "macos windows linux android gpui-macos gpui-linux",
        desktopRunId: "1001",
        androidRunId: "2001",
        gpuiMacosDir: macosDir,
        gpuiMacosSigned: true,
        gpuiLinuxDir: linuxDir,
        workDir,
      },
      fake.deps,
    );

    assert.equal(result.promoted, true);
    assert.equal(result.state.nightlies[0].platforms.android, undefined);
    assert.equal(result.state.nightlies[0].platforms["gpui-macos"], undefined);
    assert.equal(result.state.nightlies[0].platforms["gpui-linux"], undefined);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("retrying an older published Nightly syncs nightly.json back to the authoritative newest Nightly", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-sync-auth-"));
  try {
    const olderVersion = "0.21.5-nightly.20261214.1";
    const newerVersion = "0.21.5-nightly.20261215.1";
    const newerTag = nightlyReleaseTag(newerVersion);
    const olderEntry = plannedEntry(olderVersion, {
      publishedAt: "2026-12-14T23:30:00.000Z",
      platforms: {
        macos: { availableAt: "2026-12-14T23:30:00.000Z" },
        windows: { availableAt: "2026-12-14T23:30:00.000Z" },
        linux: { availableAt: "2026-12-14T23:30:00.000Z" },
      },
    });
    const newerEntry = plannedEntry(newerVersion, {
      publishedAt: "2026-12-15T23:30:00.000Z",
      platforms: {
        macos: { availableAt: "2026-12-15T23:30:00.000Z" },
        windows: { availableAt: "2026-12-15T23:30:00.000Z" },
        linux: { availableAt: "2026-12-15T23:30:00.000Z" },
      },
    });
    const sharedState = { schemaVersion: 1, nightlies: [newerEntry, olderEntry] };

    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [olderEntry] },
      targetDraft: false,
      targetVersion: olderVersion,
      extraReleases: [
        {
          id: 600,
          tag_name: newerTag,
          draft: false,
          prerelease: true,
          html_url: `https://github.com/${REPO}/releases/tag/${newerTag}`,
          assets: [{ name: "nightly.json" }],
        },
      ],
      extraReleaseAssets: {
        [newerTag]: { "nightly.json": serializeNightlyState(sharedState) },
      },
    });

    const result = await publishNightlyRelease(
      {
        repo: REPO,
        version: olderVersion,
        commit: COMMIT,
        platforms: "npm",
        npmResult: "success",
        workDir,
      },
      fake.deps,
    );

    assert.equal(result.promoted, false);
    assert.equal(platformHead(result.state, "npm")?.version, olderVersion);
    const newerPersisted = JSON.parse(fake.assetsByLookup.get(newerTag).get("nightly.json"));
    assert.equal(newerPersisted.nightlies.length, 2);
    assert.equal(platformHead(newerPersisted, "npm")?.version, olderVersion);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("pruning cleans up orphaned Nightly git tags while sparing retained tags beyond page one even when notes mention 404", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-orphan-tags-"));
  try {
    const retainedBeyondPageOne = "v0.21.5-nightly.20261203.1";
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [plannedEntry()] },
      gitTagRefs: [
        TAG,
        retainedBeyondPageOne,
        "v0.21.5-nightly.20261201.1",
        "v0.21.5-nightly.20261202.1",
      ],
      extraTagLookups: {
        [retainedBeyondPageOne]: {
          id: 999,
          tag_name: retainedBeyondPageOne,
          draft: false,
          prerelease: true,
          body: "- Fix 404 on download (#9001)",
        },
      },
    });

    const result = await publishNightlyRelease(
      {
        repo: REPO,
        version: VERSION,
        commit: COMMIT,
        platforms: "macos windows linux",
        desktopRunId: "1001",
        workDir,
      },
      fake.deps,
    );

    assert.equal(result.promoted, true);
    assert.deepEqual(fake.deletedOrphanTags, [
      "v0.21.5-nightly.20261201.1",
      "v0.21.5-nightly.20261202.1",
    ]);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("starter desktop manifest placeholders keep the Nightly release as a private draft", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-starter-manifest-"));
  try {
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [plannedEntry()] },
      starterAssetNames: ["nightly-linux.yml"],
    });

    await assert.rejects(
      () =>
        publishNightlyRelease(
          {
            repo: REPO,
            version: VERSION,
            commit: COMMIT,
            platforms: "macos windows linux",
            desktopRunId: "1001",
            workDir,
          },
          fake.deps,
        ),
      /missing: linux/,
    );

    assert.equal(fake.targetRelease.draft, true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("retrying GPUI Linux skips upload when an existing macOS binary has only a starter checksum placeholder", async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-gpui-starter-sums-"));
  try {
    const { linuxDir } = writeGpuiFixtures(workDir, { linuxContent: "linux-retry" });
    const gpuiNames = gpuiNightlyAssetNames(VERSION);
    const entry = plannedEntry(VERSION, {
      publishedAt: AT.toISOString(),
      platforms: {
        macos: { availableAt: AT.toISOString() },
        windows: { availableAt: AT.toISOString() },
        linux: { availableAt: AT.toISOString() },
      },
    });
    const fake = createFakeGitHub({
      state: { schemaVersion: 1, nightlies: [entry] },
      targetDraft: false,
      initialTargetAssets: {
        [gpuiNames.macos]: "existing-mac-dmg",
        [gpuiNames.checksums]: "",
      },
      starterAssetNames: [gpuiNames.checksums],
    });

    const result = await publishNightlyRelease(
      {
        repo: REPO,
        version: VERSION,
        commit: COMMIT,
        platforms: "gpui-linux",
        gpuiLinuxDir: linuxDir,
        workDir,
      },
      fake.deps,
    );

    assert.equal(result.state.nightlies[0].platforms["gpui-linux"], undefined);
    assert.equal(fake.targetAssets.has(gpuiNames.linux), false);
    assert.equal(fake.targetAssets.get(gpuiNames.checksums), "");
    assert.ok(fake.warnings.some((w) => w.includes("avoid dropping its checksum")));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
