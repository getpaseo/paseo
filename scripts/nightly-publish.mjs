// Publishes built Nightly Electron desktop, GPUI NATIVE-EXPERIMENTAL, Android
// APK, iOS TestFlight, and npm results to a dedicated `v<version>` GitHub
// prerelease. Owns staging, checksums, manifest validation, atomic draft-to-
// publish promotion for the Electron desktop trio, non-blocking GPUI/mobile
// publication, release notes, and pruning older Nightly releases + git tags so
// GitHub's 10-entry releases.atom feed never crowds out Stable or Beta.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { getReleaseLookupTag } from "./github-release.mjs";
import { isMainModule } from "./is-main-module.mjs";
import {
  ANDROID_PLATFORM_ARTIFACTS,
  backfillApprovedIosBuilds,
  DESKTOP_PLATFORM_ARTIFACTS,
  findReleaseByTag,
  gpuiNightlyAssetNames,
  isNightlyReleaseTag,
  listPrunedNightlyReleases,
  markReleasePublished,
  newestPublished,
  NIGHTLY_KEPT_RELEASES,
  NIGHTLY_STATE_ASSET,
  nightlyReleaseTag,
  parseNightlyState,
  parseOptions,
  RELEASES_JQ_FILTER,
  reconcileDraftReleases,
  recordAvailability,
  recordPendingPlatform,
  recordStagedPlatform,
  renderNightlyNotes,
  REQUIRED_DESKTOP_PLATFORMS,
  requireOption,
  selectLatestStateRelease,
  serializeNightlyState,
} from "./nightly-release.mjs";
import { writeChecksums } from "./release-checksums.mjs";
import { compareReleaseVersions } from "./release-version-utils.mjs";
import { collectAssets, uploadWithRetry } from "./upload-release-assets.mjs";

const PLATFORM_MANIFESTS = {
  macos: ["nightly-mac.yml"],
  windows: ["nightly.yml"],
  linux: ["nightly-linux.yml", "nightly-linux-arm64.yml"],
};

const RAW_GPUI_FILES = {
  macos: {
    asset: "Paseo-GPUI-experimental-macos-arm64.dmg",
    sums: "SHA256SUMS-gpui-experimental-macos-arm64.txt",
  },
  linux: {
    asset: "paseo-gpui-experimental-linux-x64.tar.gz",
    sums: "SHA256SUMS-gpui-experimental-linux-x64.txt",
  },
};

const SUM_LINE_PATTERN = /^(?<hash>[0-9a-f]{64})  (?<file>[^\s/\\][^/\\]*)$/i;

function defaultRunGh(args) {
  const command = process.platform === "win32" ? "gh.exe" : "gh";
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    return { status: 1, stdout: "", stderr: result.error.message };
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function defaultSleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function defaultMergeMacManifest(arm64Path, x64Path, outputPath) {
  const { mergeMacManifest } = await import("./merge-mac-manifest.mjs");
  return mergeMacManifest(arm64Path, x64Path, outputPath);
}

async function defaultValidateManifest(manifestPath, expectedVersion) {
  const [{ load }, { MACOS_MINIMUM_DARWIN_VERSION }] = await Promise.all([
    import("js-yaml"),
    import("./merge-mac-manifest.mjs"),
  ]);
  const manifest = load(readFileSync(manifestPath, "utf8")) ?? {};
  if (manifest.version !== expectedVersion) {
    throw new Error(
      `${path.basename(manifestPath)}: version=${manifest.version}, expected ${expectedVersion}`,
    );
  }
  if (
    manifestPath.endsWith("-mac.yml") &&
    manifest.minimumSystemVersion !== MACOS_MINIMUM_DARWIN_VERSION
  ) {
    throw new Error(
      `${path.basename(manifestPath)}: minimumSystemVersion=${manifest.minimumSystemVersion}, expected ${MACOS_MINIMUM_DARWIN_VERSION}`,
    );
  }
}

function copyMatchingFiles(sourceDir, targetDir, predicate) {
  if (!existsSync(sourceDir)) {
    return;
  }
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.isFile() && predicate(entry.name)) {
      copyFileSync(path.join(sourceDir, entry.name), path.join(targetDir, entry.name));
    }
  }
}

const LINUX_UNVERSIONED_ASSETS = new Set([
  "Paseo-x86_64.AppImage",
  "Paseo-x86_64.AppImage.blockmap",
  "Paseo-arm64.AppImage",
  "Paseo-arm64.AppImage.blockmap",
]);

function isPlatformAsset(platform, version, fileName) {
  if (platform === "windows") {
    return (
      fileName.startsWith(`Paseo-Setup-${version}-`) ||
      fileName.startsWith(`Paseo-Setup-${version}.`)
    );
  }
  if (platform === "linux") {
    return fileName.startsWith(`Paseo-${version}-`) || LINUX_UNVERSIONED_ASSETS.has(fileName);
  }
  return fileName.startsWith(`Paseo-${version}-`);
}

function recordUploadedPlatform(state, { version, platform, isDraft, now }) {
  if (isDraft) {
    return recordStagedPlatform(state, { version, platform }).state;
  }
  return recordAvailability(state, { version, platform, at: now() }).state;
}

function isNotFoundGhError(result) {
  if (result.status === 0) {
    return false;
  }
  return /\b404\b|not found/i.test(result.stderr || "");
}

function assertGhSuccess(result, description) {
  if (result.status !== 0) {
    const details = `${result.stdout}\n${result.stderr}`.trim();
    throw new Error(
      `${description} failed (exit ${result.status})${details ? `: ${details}` : ""}`,
    );
  }
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function assertRegularFile(filePath) {
  const stats = lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Expected regular file (not symlink or directory): ${filePath}`);
  }
  return stats.size;
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function parseChecksumsFile(sumsPath) {
  assertRegularFile(sumsPath);
  const entries = new Map();
  const lines = readFileSync(sumsPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
  for (const line of lines) {
    const match = line.match(SUM_LINE_PATTERN);
    if (!match?.groups) {
      throw new Error(`Malformed checksum line in ${sumsPath}: "${line}"`);
    }
    const { hash, file } = match.groups;
    if (file.includes("..") || entries.has(file)) {
      throw new Error(`Invalid or duplicate checksum entry "${file}" in ${sumsPath}`);
    }
    entries.set(file, hash.toLowerCase());
  }
  if (entries.size === 0) {
    throw new Error(`Checksum file is empty: ${sumsPath}`);
  }
  return entries;
}

async function verifyRawGpuiDeliverable({ dir, assetName, sumsName }) {
  const assetPath = path.join(dir, assetName);
  const sumsPath = path.join(dir, sumsName);
  assertRegularFile(assetPath);
  const sums = parseChecksumsFile(sumsPath);
  const expectedHash = sums.get(assetName);
  if (!expectedHash) {
    throw new Error(`${sumsName} is missing checksum entry for ${assetName}`);
  }
  const actualHash = await sha256File(assetPath);
  if (actualHash !== expectedHash) {
    throw new Error(
      `Checksum mismatch for ${assetName}: expected ${expectedHash}, got ${actualHash}`,
    );
  }
  return { assetPath, hash: actualHash };
}

function listAllReleases(runGh, repo) {
  const result = runGh(["api", `repos/${repo}/releases?per_page=100`, "--jq", RELEASES_JQ_FILTER]);
  assertGhSuccess(result, `Listing releases for ${repo}`);
  return JSON.parse(result.stdout);
}

function findTargetRelease({ releases, repo, tag }) {
  const found = findReleaseByTag(releases, tag);
  if (!found) {
    throw new Error(`Nightly release ${tag} (draft or published) was not found in ${repo}.`);
  }
  return found;
}

function listRemoteAssetNames({ runGh, repo, releaseId }) {
  const result = runGh(["api", `repos/${repo}/releases/${releaseId}/assets?per_page=100`]);
  assertGhSuccess(result, `Listing assets for release ${releaseId}`);
  return new Set(
    JSON.parse(result.stdout)
      .filter((asset) => asset.state !== "starter")
      .map((asset) => asset.name),
  );
}

function downloadDesktopArtifacts({ desktopRunId, buildsDir, repo, runGh, log }) {
  if (!desktopRunId) {
    return;
  }
  for (const artifact of Object.values(DESKTOP_PLATFORM_ARTIFACTS).flat()) {
    const artifactDir = path.join(buildsDir, artifact);
    mkdirSync(artifactDir, { recursive: true });
    const result = runGh([
      "run",
      "download",
      String(desktopRunId),
      "--name",
      artifact,
      "--dir",
      artifactDir,
      "--repo",
      repo,
    ]);
    if (result.status !== 0) {
      log(`${artifact} was not built`);
    }
  }
}

function copyPlatformAssets(buildsDir, stagedDir, platform, version) {
  for (const artifact of DESKTOP_PLATFORM_ARTIFACTS[platform]) {
    copyMatchingFiles(path.join(buildsDir, artifact), path.join(stagedDir, platform), (name) =>
      isPlatformAsset(platform, version, name),
    );
  }
}

async function stageDesktopBuilds({
  version,
  buildsDir,
  stagedDir,
  manifestsDir,
  mergeMacManifest,
}) {
  mkdirSync(manifestsDir, { recursive: true });
  for (const platform of REQUIRED_DESKTOP_PLATFORMS) {
    mkdirSync(path.join(stagedDir, platform), { recursive: true });
  }

  const [macManifestName] = PLATFORM_MANIFESTS.macos;
  const [macArm64Artifact, macX64Artifact] = DESKTOP_PLATFORM_ARTIFACTS.macos;
  const macArm64Manifest = path.join(buildsDir, macArm64Artifact, macManifestName);
  const macX64Manifest = path.join(buildsDir, macX64Artifact, macManifestName);
  if (existsSync(macArm64Manifest) && existsSync(macX64Manifest)) {
    copyPlatformAssets(buildsDir, stagedDir, "macos", version);
    await mergeMacManifest(
      macArm64Manifest,
      macX64Manifest,
      path.join(manifestsDir, macManifestName),
    );
  }

  const [winArtifact] = DESKTOP_PLATFORM_ARTIFACTS.windows;
  const [winManifestName] = PLATFORM_MANIFESTS.windows;
  const winManifest = path.join(buildsDir, winArtifact, winManifestName);
  if (existsSync(winManifest)) {
    copyPlatformAssets(buildsDir, stagedDir, "windows", version);
    copyFileSync(winManifest, path.join(manifestsDir, winManifestName));
  }

  const [linuxArm64Artifact, linuxX64Artifact] = DESKTOP_PLATFORM_ARTIFACTS.linux;
  const [linuxX64ManifestName, linuxArm64ManifestName] = PLATFORM_MANIFESTS.linux;
  const linuxArm64Manifest = path.join(buildsDir, linuxArm64Artifact, linuxArm64ManifestName);
  const linuxX64Manifest = path.join(buildsDir, linuxX64Artifact, linuxX64ManifestName);
  if (existsSync(linuxArm64Manifest) && existsSync(linuxX64Manifest)) {
    copyPlatformAssets(buildsDir, stagedDir, "linux", version);
    copyFileSync(linuxX64Manifest, path.join(manifestsDir, linuxX64ManifestName));
    copyFileSync(linuxArm64Manifest, path.join(manifestsDir, linuxArm64ManifestName));
  }
}

async function uploadDesktopPlatforms({
  requestedPlatforms,
  state,
  version,
  isDraft,
  dirs,
  uploadFiles,
  validateManifest,
  now,
  log,
  warn,
}) {
  let current = state;
  for (const platform of REQUIRED_DESKTOP_PLATFORMS) {
    const manifestPaths = PLATFORM_MANIFESTS[platform].map((name) =>
      path.join(dirs.manifests, name),
    );
    if (!requestedPlatforms.has(platform)) {
      log(`${platform} already staged or published for Nightly ${version}.`);
      continue;
    }
    if (manifestPaths.some((manifestPath) => !existsSync(manifestPath))) {
      warn(`::warning::${platform} is not available in Nightly ${version}.`);
      continue;
    }
    try {
      for (const manifestPath of manifestPaths) {
        await validateManifest(manifestPath, version);
      }
      const platformStagedDir = path.join(dirs.staged, platform);
      await writeChecksums(platformStagedDir, `SHA256SUMS-${version}-${platform}.txt`);
      const assets = collectAssets(platformStagedDir);
      if (assets.length === 0) {
        warn(`::warning::${platform} produced no installer assets for Nightly ${version}.`);
        continue;
      }
      if ((await uploadFiles([...assets, ...manifestPaths])) !== 0) {
        warn(`::warning::${platform} failed to upload assets for Nightly ${version}.`);
        continue;
      }
      current = recordUploadedPlatform(current, { version, platform, isDraft, now });
    } catch (error) {
      warn(`::warning::${platform} publish threw an error: ${formatError(error)}`);
    }
  }
  return current;
}

/**
 * Builds the merged GPUI `SHA256SUMS` file by preserving any sibling platform's
 * checksum already attached to the release. Checks the release asset inventory
 * first so fresh drafts proceed cleanly, while a failed download of an existing
 * checksum file returns null so we never overwrite sibling hashes.
 */
function buildMergedGpuiChecksums({
  runGh,
  repo,
  releaseId,
  releaseLookup,
  gpuiNames,
  newHashes,
  stagedDir,
  gpuiStageDir,
  warn,
}) {
  const checksumsName = gpuiNames.checksums;
  const mergedHashes = new Map();
  const remoteAssets = listRemoteAssetNames({ runGh, repo, releaseId });
  const siblingAssets = [gpuiNames.macos, gpuiNames.linux].filter(
    (name) => !newHashes.has(name) && remoteAssets.has(name),
  );
  if (remoteAssets.has(checksumsName)) {
    const existingSumsDir = path.join(stagedDir, "gpui-existing-sums");
    mkdirSync(existingSumsDir, { recursive: true });
    const downloadExisting = runGh([
      "release",
      "download",
      releaseLookup,
      "--pattern",
      checksumsName,
      "--dir",
      existingSumsDir,
      "--repo",
      repo,
    ]);
    const existingSumsPath = path.join(existingSumsDir, checksumsName);
    if (downloadExisting.status !== 0 || !existsSync(existingSumsPath)) {
      warn(
        `::warning::Could not inspect existing ${checksumsName}; skipping GPUI upload to avoid overwriting sibling checksums.`,
      );
      return null;
    }
    for (const [file, hash] of parseChecksumsFile(existingSumsPath)) {
      mergedHashes.set(file, hash);
    }
  } else if (siblingAssets.length > 0) {
    warn(
      `::warning::Sibling GPUI asset (${siblingAssets.join(", ")}) exists without a completed ${checksumsName}; skipping GPUI upload to avoid dropping its checksum.`,
    );
    return null;
  }
  for (const [file, hash] of newHashes) {
    mergedHashes.set(file, hash);
  }
  const checksumsPath = path.join(gpuiStageDir, checksumsName);
  const lines = [...mergedHashes.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([file, hash]) => `${hash}  ${file}`);
  writeFileSync(checksumsPath, `${lines.join("\n")}\n`);
  return checksumsPath;
}

/**
 * Stages verified GPUI NATIVE-EXPERIMENTAL artifacts for whichever platform(s)
 * succeeded (macOS requires `gpuiMacosSigned === true`), generates/merges
 * `Paseo-GPUI-NATIVE-EXPERIMENTAL-SHA256SUMS-<version>.txt`, and uploads them
 * to the release. Never throws so GPUI failure cannot block Electron Nightly.
 */
async function uploadGpuiPlatforms({
  requestedPlatforms,
  state,
  version,
  releaseId,
  releaseLookup,
  repo,
  isDraft,
  gpuiMacosDir,
  gpuiMacosSigned,
  gpuiLinuxDir,
  dirs,
  runGh,
  uploadFiles,
  now,
  log,
  warn,
}) {
  const names = gpuiNightlyAssetNames(version);
  const gpuiStageDir = path.join(dirs.staged, "gpui");
  rmSync(gpuiStageDir, { recursive: true, force: true });
  mkdirSync(gpuiStageDir, { recursive: true });

  const uploadedDeliverables = [];
  const uploadedPlatforms = [];
  const newHashes = new Map();

  const tryStage = async ({ platform, dir, targetName, rawSpec }) => {
    if (!requestedPlatforms.has(platform)) {
      return;
    }
    if (!dir || !existsSync(dir)) {
      return;
    }
    if (platform === "gpui-macos" && !gpuiMacosSigned) {
      warn("::warning::Skipping macOS GPUI upload because build was not signed and notarized.");
      return;
    }
    try {
      const { assetPath, hash } = await verifyRawGpuiDeliverable({
        dir,
        assetName: rawSpec.asset,
        sumsName: rawSpec.sums,
      });
      const destPath = path.join(gpuiStageDir, targetName);
      copyFileSync(assetPath, destPath);
      uploadedDeliverables.push(destPath);
      uploadedPlatforms.push(platform);
      newHashes.set(targetName, hash);
    } catch (error) {
      warn(`::warning::${platform} verification failed: ${formatError(error)}`);
    }
  };

  await tryStage({
    platform: "gpui-macos",
    dir: gpuiMacosDir,
    targetName: names.macos,
    rawSpec: RAW_GPUI_FILES.macos,
  });
  await tryStage({
    platform: "gpui-linux",
    dir: gpuiLinuxDir,
    targetName: names.linux,
    rawSpec: RAW_GPUI_FILES.linux,
  });

  if (uploadedDeliverables.length === 0) {
    return state;
  }

  try {
    const checksumsPath = buildMergedGpuiChecksums({
      runGh,
      repo,
      releaseId,
      releaseLookup,
      gpuiNames: names,
      newHashes,
      stagedDir: dirs.staged,
      gpuiStageDir,
      warn,
    });
    if (!checksumsPath) {
      return state;
    }

    if ((await uploadFiles([...uploadedDeliverables, checksumsPath])) !== 0) {
      warn(`::warning::Failed to upload GPUI NATIVE-EXPERIMENTAL assets for Nightly ${version}.`);
      return state;
    }

    let current = state;
    for (const platform of uploadedPlatforms) {
      current = recordUploadedPlatform(current, { version, platform, isDraft, now });
    }
    log(`Uploaded GPUI NATIVE-EXPERIMENTAL (${uploadedPlatforms.join(", ")}) for ${version}.`);
    return current;
  } catch (error) {
    warn(`::warning::GPUI publish threw an error: ${formatError(error)}`);
    return state;
  }
}

function recordNpmAvailability({ requestedPlatforms, npmResult, state, version, now, log, warn }) {
  if (!requestedPlatforms.has("npm")) {
    log(`npm already offers Nightly ${version}.`);
    return state;
  }
  if (npmResult !== "success") {
    warn(`::warning::npm did not publish Nightly ${version}.`);
    return state;
  }
  return recordAvailability(state, { version, platform: "npm", at: now() }).state;
}

async function uploadAndroidPlatform({
  requestedPlatforms,
  androidRunId,
  state,
  version,
  isDraft,
  repo,
  dirs,
  runGh,
  uploadFiles,
  now,
  log,
  warn,
}) {
  if (!requestedPlatforms.has("android")) {
    return state;
  }
  if (!androidRunId) {
    warn(`::warning::android is not available in Nightly ${version}.`);
    return state;
  }

  try {
    const [artifact] = ANDROID_PLATFORM_ARTIFACTS.android;
    const artifactDir = path.join(dirs.builds, artifact);
    mkdirSync(artifactDir, { recursive: true });
    const downloadResult = runGh([
      "run",
      "download",
      String(androidRunId),
      "--name",
      artifact,
      "--dir",
      artifactDir,
      "--repo",
      repo,
    ]);
    if (downloadResult.status !== 0) {
      warn(`::warning::${artifact} was not built for Nightly ${version}.`);
      return state;
    }

    const apkName = `Paseo-${version}-android.apk`;
    const sourceApk = path.join(artifactDir, apkName);
    if (!existsSync(sourceApk)) {
      warn(`::warning::${apkName} was not found in ${artifact}.`);
      return state;
    }

    const stagedAndroidDir = path.join(dirs.staged, "android");
    mkdirSync(stagedAndroidDir, { recursive: true });
    copyFileSync(sourceApk, path.join(stagedAndroidDir, apkName));
    await writeChecksums(stagedAndroidDir, `SHA256SUMS-${version}-android.txt`);

    const assets = collectAssets(stagedAndroidDir);
    if (assets.length === 0 || (await uploadFiles(assets)) !== 0) {
      warn(`::warning::android failed to upload for Nightly ${version}.`);
      return state;
    }

    log(`Uploaded Android Nightly ${version}.`);
    return recordUploadedPlatform(state, { version, platform: "android", isDraft, now });
  } catch (error) {
    warn(`::warning::android publish threw an error: ${formatError(error)}`);
    return state;
  }
}

function parseIosResultJson(iosResultJson, warn) {
  const trimmed = String(iosResultJson ?? "").trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    warn(`::warning::Failed to parse iOS Nightly result JSON: ${formatError(error)}`);
    return null;
  }
}

function reconcilePendingIos({ parsed, state, now, log }) {
  if (!parsed) {
    return { state, changed: false };
  }
  const approvedBuilds = Array.isArray(parsed.approvedBuilds) ? parsed.approvedBuilds : [];
  const terminalBuilds = Array.isArray(parsed.terminalBuilds) ? parsed.terminalBuilds : [];
  if (approvedBuilds.length === 0 && terminalBuilds.length === 0) {
    return { state, changed: false };
  }

  const reconciled = backfillApprovedIosBuilds(state, {
    approvedBuilds,
    terminalBuilds,
    at: now(),
  });
  let changed = false;
  if (reconciled.backfilledVersions.length > 0) {
    changed = true;
    log(
      `Backfilled approved iOS TestFlight Nightlies: ${reconciled.backfilledVersions.join(", ")}.`,
    );
  }
  if (reconciled.clearedVersions.length > 0) {
    changed = true;
    log(
      `Cleared rejected/expired pending iOS Nightlies: ${reconciled.clearedVersions.join(", ")}.`,
    );
  }
  return { state: reconciled.state, changed };
}

function recordCurrentIosNightly({ parsed, state, version, now, log, warn }) {
  if (!parsed) {
    warn(`::warning::ios did not publish Nightly ${version}.`);
    return { state, changed: false };
  }
  const appVersion = parsed.appVersion || "0.999.0";
  if (parsed.status === "available" && parsed.buildNumber) {
    const buildNumber = String(parsed.buildNumber);
    log(`Recorded available iOS Nightly ${version} (${appVersion} #${buildNumber}).`);
    return {
      state: recordAvailability(state, {
        version,
        platform: "ios",
        at: now(),
        metadata: { appVersion, buildNumber },
      }).state,
      changed: true,
    };
  }
  if (parsed.status === "pending_review" && parsed.buildNumber) {
    const buildNumber = String(parsed.buildNumber);
    log(
      `Recorded pending iOS TestFlight review for Nightly ${version} (${appVersion} #${buildNumber}).`,
    );
    return {
      state: recordPendingPlatform(state, {
        version,
        platform: "ios",
        details: { appVersion, buildNumber, submittedAt: now().toISOString() },
      }).state,
      changed: true,
    };
  }
  if (parsed.status === "skipped_pending_review") {
    log(
      `Skipped iOS Nightly ${version} because a previous 0.999.0 TestFlight build is still in Apple review.`,
    );
    return { state, changed: false };
  }
  warn(
    `::warning::ios did not publish Nightly ${version} (status: ${parsed.status ?? "unknown"}).`,
  );
  return { state, changed: false };
}

function applyIosWorkflowResult({
  requestedPlatforms,
  iosResultJson,
  state,
  version,
  now,
  log,
  warn,
}) {
  const parsed = parseIosResultJson(iosResultJson, warn);
  const reconciled = reconcilePendingIos({ parsed, state, now, log });
  let current = reconciled.state;
  let changed = reconciled.changed;

  if (requestedPlatforms.has("ios")) {
    const recorded = recordCurrentIosNightly({ parsed, state: current, version, now, log, warn });
    current = recorded.state;
    changed = changed || recorded.changed;
  }

  return { state: current, changed };
}

const NIGHTLY_TAGS_JQ_FILTER = '[.[].ref | sub("^refs/tags/"; "") | select(contains("-nightly."))]';

function listNightlyTagRefs(runGh, repo) {
  const result = runGh([
    "api",
    `repos/${repo}/git/matching-refs/tags/v`,
    "--jq",
    NIGHTLY_TAGS_JQ_FILTER,
  ]);
  if (result.status !== 0) {
    return null;
  }
  const parsed = JSON.parse(result.stdout || "[]");
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((tag) => isNightlyReleaseTag(tag));
}

function pruneOlderNightlyReleases({ runGh, repo, newestPublishedVersion, keep, log, warn }) {
  const releases = listAllReleases(runGh, repo);
  const { publishedToDelete, draftsToDelete } = listPrunedNightlyReleases(releases, {
    keep,
    newestPublishedVersion,
  });

  const deletedTags = new Set();
  for (const draft of draftsToDelete) {
    log(`Deleting stale Nightly draft ${draft.tag_name} (id ${draft.id}).`);
    assertGhSuccess(
      runGh(["api", `repos/${repo}/releases/${draft.id}`, "-X", "DELETE"]),
      `Deleting stale Nightly draft ${draft.tag_name}`,
    );
    deletedTags.add(draft.tag_name);
  }

  for (const old of publishedToDelete) {
    log(`Pruning old Nightly release and tag ${old.tag_name}.`);
    assertGhSuccess(
      runGh(["release", "delete", old.tag_name, "--yes", "--cleanup-tag", "--repo", repo]),
      `Pruning Nightly release ${old.tag_name}`,
    );
    deletedTags.add(old.tag_name);
  }

  // Clean up any orphaned Nightly git tags whose release was already removed
  // (e.g. if a previous --cleanup-tag crashed between deleting the release and
  // deleting its ref), since bare tags still occupy slots in releases.atom.
  const nightlyTagRefs = listNightlyTagRefs(runGh, repo);
  if (!nightlyTagRefs) {
    return;
  }
  const keptTags = new Set(
    releases
      .filter(
        (release) => isNightlyReleaseTag(release?.tag_name) && !deletedTags.has(release.tag_name),
      )
      .map((release) => release.tag_name),
  );
  if (newestPublishedVersion) {
    keptTags.add(nightlyReleaseTag(newestPublishedVersion));
  }
  for (const tag of nightlyTagRefs) {
    if (keptTags.has(tag)) {
      continue;
    }
    // Confirm the release is genuinely absent by tag before deleting the git ref,
    // so a retained Nightly beyond page 1 of listAllReleases is never stripped.
    const lookupRelease = runGh(["api", `repos/${repo}/releases/tags/${tag}`]);
    if (!isNotFoundGhError(lookupRelease)) {
      continue;
    }
    log(`Deleting orphaned Nightly git tag ${tag}.`);
    const deleteRef = runGh(["api", `repos/${repo}/git/refs/tags/${tag}`, "-X", "DELETE"]);
    if (deleteRef.status !== 0 && !isNotFoundGhError(deleteRef)) {
      warn(`::warning::Failed to delete orphaned Nightly tag ${tag}.`);
    }
  }
}

const DEFAULT_PUBLISH_DEPS = {
  runGh: defaultRunGh,
  mergeMacManifest: defaultMergeMacManifest,
  validateManifest: defaultValidateManifest,
  sleep: defaultSleep,
  now: () => new Date(),
  log: console.log,
  warn: console.warn,
  uploadAttempts: 5,
  uploadBackoffMs: 15_000,
  keptReleases: NIGHTLY_KEPT_RELEASES,
};

function createReleaseUploader({ releaseLookup, repo, runGh, sleep, warn, attempts, backoffMs }) {
  return (files) =>
    uploadWithRetry(
      { release: releaseLookup, files, repo },
      {
        attempts,
        backoffMs,
        sleep,
        upload: ({ release: targetRelease, file, repo: targetRepo }) => {
          const result = runGh([
            "release",
            "upload",
            targetRelease,
            file,
            "--clobber",
            "--repo",
            targetRepo,
          ]);
          if (result.status !== 0 && result.stderr?.trim()) {
            warn(`gh release upload ${path.basename(file)} failed: ${result.stderr.trim()}`);
          }
          return result.status;
        },
      },
    );
}

async function runBackfillOnly({
  state,
  iosResultJson,
  version,
  tag,
  releaseLookup,
  stateReleaseLookup,
  repo,
  dirs,
  statePath,
  uploadFiles,
  uploadStateToAuthoritative,
  runGh,
  now,
  log,
  warn,
}) {
  const iosOutcome = applyIosWorkflowResult({
    requestedPlatforms: new Set(),
    iosResultJson,
    state,
    version: "",
    now,
    log,
    warn,
  });
  if (!iosOutcome.changed) {
    log("No pending iOS TestFlight approvals to backfill.");
    return { state: iosOutcome.state, promoted: false };
  }
  await persistStateAndNotes({
    state: iosOutcome.state,
    version,
    tag,
    releaseLookup,
    stateReleaseLookup,
    repo,
    dirs,
    statePath,
    uploadFiles,
    uploadStateToAuthoritative,
    runGh,
  });
  return { state: iosOutcome.state, promoted: false };
}

async function persistStateAndNotes({
  state,
  version,
  tag,
  releaseLookup,
  stateReleaseLookup,
  repo,
  dirs,
  statePath,
  uploadFiles,
  uploadStateToAuthoritative,
  runGh,
}) {
  writeFileSync(statePath, serializeNightlyState(state));
  if (stateReleaseLookup && stateReleaseLookup !== releaseLookup) {
    if ((await uploadStateToAuthoritative([statePath])) !== 0) {
      throw new Error(
        `Failed to sync ${NIGHTLY_STATE_ASSET} to authoritative Nightly ${stateReleaseLookup}.`,
      );
    }
  }
  if ((await uploadFiles([statePath])) !== 0) {
    throw new Error(`Failed to upload ${NIGHTLY_STATE_ASSET} to ${tag}.`);
  }
  const notesPath = path.join(dirs.nightly, "notes.md");
  writeFileSync(notesPath, renderNightlyNotes(state, { repository: repo, version }));
  assertGhSuccess(
    runGh(["release", "edit", releaseLookup, "--notes-file", notesPath, "--repo", repo]),
    `Updating release notes for ${tag}`,
  );
}

function collectPublishedAssetPlatforms(remoteAssets, version) {
  const gpuiNames = gpuiNightlyAssetNames(version);
  const platforms = [...REQUIRED_DESKTOP_PLATFORMS];
  if (
    remoteAssets.has(`Paseo-${version}-android.apk`) &&
    remoteAssets.has(`SHA256SUMS-${version}-android.txt`)
  ) {
    platforms.push("android");
  }
  if (remoteAssets.has(gpuiNames.checksums)) {
    if (remoteAssets.has(gpuiNames.macos)) {
      platforms.push("gpui-macos");
    }
    if (remoteAssets.has(gpuiNames.linux)) {
      platforms.push("gpui-linux");
    }
  }
  return platforms;
}

async function promoteDraftRelease({
  state,
  version,
  tag,
  commit,
  release,
  repo,
  dirs,
  statePath,
  uploadFiles,
  runGh,
  now,
  log,
  warn,
  keptReleases,
}) {
  const remoteAssets = listRemoteAssetNames({ runGh, repo, releaseId: release.id });
  const missingDesktop = REQUIRED_DESKTOP_PLATFORMS.filter((platform) =>
    PLATFORM_MANIFESTS[platform].some((manifestName) => !remoteAssets.has(manifestName)),
  );

  if (missingDesktop.length > 0) {
    writeFileSync(statePath, serializeNightlyState(state));
    if ((await uploadFiles([statePath])) !== 0) {
      warn(`::warning::Failed to persist draft ${NIGHTLY_STATE_ASSET} on ${tag}.`);
    }
    throw new Error(
      `Electron desktop builds incomplete for ${tag} (missing: ${missingDesktop.join(", ")}); release stays a draft.`,
    );
  }

  const existingHead = newestPublished(state);
  if (existingHead && compareReleaseVersions(version, existingHead.version) < 0) {
    throw new Error(
      `Refusing to promote older draft ${tag} because newer Nightly v${existingHead.version} is already published.`,
    );
  }

  const nextState = markReleasePublished(state, {
    version,
    at: now(),
    platforms: collectPublishedAssetPlatforms(remoteAssets, version),
  }).state;

  // Stage final nightly.json on the draft BEFORE flipping draft=false so the
  // published release is atomic with zero post-PATCH upload window. If the PATCH
  // fails, reconcileDraftReleases clears publishedAt on read using GitHub's live
  // draft status so the draft stays retryable.
  writeFileSync(statePath, serializeNightlyState(nextState));
  if ((await uploadFiles([statePath])) !== 0) {
    throw new Error(`Failed to upload final ${NIGHTLY_STATE_ASSET} to ${tag}.`);
  }

  const notesPath = path.join(dirs.nightly, "notes.md");
  writeFileSync(notesPath, renderNightlyNotes(nextState, { repository: repo, version }));
  const targetCommit = commit || nextState.nightlies.find((n) => n.version === version)?.commit;
  if (!targetCommit) {
    throw new Error(`Missing commit SHA for promoting ${tag}.`);
  }

  const promoteResult = runGh([
    "api",
    `repos/${repo}/releases/${release.id}`,
    "-X",
    "PATCH",
    "-f",
    `tag_name=${tag}`,
    "-f",
    `target_commitish=${targetCommit}`,
    "-f",
    `name=Paseo Nightly ${tag}`,
    "-F",
    `body=@${notesPath}`,
    "-F",
    "draft=false",
    "-F",
    "prerelease=true",
    "-f",
    "make_latest=false",
  ]);
  assertGhSuccess(promoteResult, `Promoting Nightly prerelease ${tag}`);
  if (JSON.parse(promoteResult.stdout || "{}").draft !== false) {
    throw new Error(`Promoted release ${tag} is still a draft.`);
  }

  pruneOlderNightlyReleases({
    runGh,
    repo,
    newestPublishedVersion: version,
    keep: keptReleases,
    log,
    warn,
  });

  return { state: nextState, promoted: true };
}

function parseRequestedPlatforms(platforms) {
  if (Array.isArray(platforms)) {
    return new Set(platforms);
  }
  const tokens = String(platforms ?? "")
    .split(/\s+/)
    .filter(Boolean);
  return new Set(tokens);
}

export async function publishNightlyRelease(options, deps = {}) {
  const {
    repo,
    version = "",
    targetVersion = "",
    commit = "",
    platforms = "",
    desktopRunId = "",
    androidRunId = "",
    gpuiMacosDir = "",
    gpuiMacosSigned = false,
    gpuiLinuxDir = "",
    iosResultJson = "",
    npmResult = "skipped",
    workDir = process.cwd(),
  } = options;
  const resolved = { ...DEFAULT_PUBLISH_DEPS, ...deps };
  const { runGh, mergeMacManifest, validateManifest, now, log, warn, keptReleases } = resolved;

  const requestedPlatforms = parseRequestedPlatforms(platforms);
  const isBackfillOnly = !version && requestedPlatforms.size === 0;
  const effectiveVersion = isBackfillOnly ? targetVersion : version;
  if (!effectiveVersion) {
    throw new Error("Missing --version (or --target-version for iOS backfill).");
  }
  const tag = nightlyReleaseTag(effectiveVersion);

  const dirs = {
    nightly: path.join(workDir, "nightly"),
    builds: path.join(workDir, "builds"),
    staged: path.join(workDir, "staged"),
    manifests: path.join(workDir, "manifests"),
  };
  const statePath = path.join(dirs.nightly, NIGHTLY_STATE_ASSET);
  mkdirSync(dirs.nightly, { recursive: true });

  const releases = listAllReleases(runGh, repo);
  const release = findTargetRelease({ releases, repo, tag });
  const releaseLookup = getReleaseLookupTag(release);
  const isDraft = release.draft === true;

  // Read shared history from the newest Nightly release holding nightly.json so
  // retrying an older Nightly never loses newer records or leaves the current
  // authoritative copy stale.
  const { stateRelease } = selectLatestStateRelease(releases);
  const authoritativeRelease = stateRelease ?? release;
  const stateReleaseLookup = getReleaseLookupTag(authoritativeRelease);

  assertGhSuccess(
    runGh([
      "release",
      "download",
      stateReleaseLookup,
      "--pattern",
      NIGHTLY_STATE_ASSET,
      "--dir",
      dirs.nightly,
      "--repo",
      repo,
    ]),
    `Downloading ${NIGHTLY_STATE_ASSET} from ${authoritativeRelease.tag_name}`,
  );

  const uploadFiles = createReleaseUploader({
    releaseLookup,
    repo,
    runGh,
    sleep: resolved.sleep,
    warn,
    attempts: resolved.uploadAttempts,
    backoffMs: resolved.uploadBackoffMs,
  });
  const uploadStateToAuthoritative = createReleaseUploader({
    releaseLookup: stateReleaseLookup,
    repo,
    runGh,
    sleep: resolved.sleep,
    warn,
    attempts: resolved.uploadAttempts,
    backoffMs: resolved.uploadBackoffMs,
  });

  let state = reconcileDraftReleases(parseNightlyState(readFileSync(statePath, "utf8")), releases);

  if (isBackfillOnly) {
    return runBackfillOnly({
      state,
      iosResultJson,
      version: effectiveVersion,
      tag,
      releaseLookup,
      stateReleaseLookup,
      repo,
      dirs,
      statePath,
      uploadFiles,
      uploadStateToAuthoritative,
      runGh,
      now,
      log,
      warn,
    });
  }

  downloadDesktopArtifacts({ desktopRunId, buildsDir: dirs.builds, repo, runGh, log });
  await stageDesktopBuilds({
    version,
    buildsDir: dirs.builds,
    stagedDir: dirs.staged,
    manifestsDir: dirs.manifests,
    mergeMacManifest,
  });

  state = await uploadDesktopPlatforms({
    requestedPlatforms,
    state,
    version,
    isDraft,
    dirs,
    uploadFiles,
    validateManifest,
    now,
    log,
    warn,
  });
  state = await uploadGpuiPlatforms({
    requestedPlatforms,
    state,
    version,
    releaseId: release.id,
    releaseLookup,
    repo,
    isDraft,
    gpuiMacosDir,
    gpuiMacosSigned: Boolean(gpuiMacosSigned),
    gpuiLinuxDir,
    dirs,
    runGh,
    uploadFiles,
    now,
    log,
    warn,
  });
  state = recordNpmAvailability({ requestedPlatforms, npmResult, state, version, now, log, warn });
  state = await uploadAndroidPlatform({
    requestedPlatforms,
    androidRunId,
    state,
    version,
    isDraft,
    repo,
    dirs,
    runGh,
    uploadFiles,
    now,
    log,
    warn,
  });
  state = applyIosWorkflowResult({
    requestedPlatforms,
    iosResultJson,
    state,
    version,
    now,
    log,
    warn,
  }).state;

  if (!isDraft) {
    await persistStateAndNotes({
      state,
      version,
      tag,
      releaseLookup,
      stateReleaseLookup,
      repo,
      dirs,
      statePath,
      uploadFiles,
      uploadStateToAuthoritative,
      runGh,
    });
    return { state, promoted: false };
  }

  return promoteDraftRelease({
    state,
    version,
    tag,
    commit,
    release,
    repo,
    dirs,
    statePath,
    uploadFiles,
    runGh,
    now,
    log,
    warn,
    keptReleases,
  });
}

if (isMainModule(import.meta.url)) {
  const options = parseOptions(process.argv.slice(2));
  const version = options.version ?? "";
  const targetVersion = options["target-version"] ?? "";
  const iosResultJson = options["ios-result-json"] ?? "";
  if (!version && !targetVersion) {
    throw new Error("Missing --version.");
  }
  await publishNightlyRelease({
    repo: requireOption(options, "repo"),
    version,
    targetVersion,
    commit: options.commit ?? "",
    platforms: options.platforms ?? "",
    desktopRunId: options["desktop-run"] ?? "",
    androidRunId: options["android-run"] ?? "",
    gpuiMacosDir: options["gpui-macos-dir"] ?? "",
    gpuiMacosSigned: options["gpui-macos-signed"] === "true",
    gpuiLinuxDir: options["gpui-linux-dir"] ?? "",
    iosResultJson,
    npmResult: options["npm-result"] || "skipped",
  });
}
