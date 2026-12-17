// Publishes built Nightly desktop, mobile (Android APK / iOS TestFlight), and
// npm results to the rolling Nightly GitHub prerelease (`0.0.0-nightly`). Owns
// staging, checksums, per-platform error isolation, manifest rollback on upload
// failure, Linux unversioned AppImage ordering, release notes, and asset rotation.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { isMainModule } from "./is-main-module.mjs";
import {
  ANDROID_PLATFORM_ARTIFACTS,
  backfillApprovedIosBuilds,
  DESKTOP_PLATFORM_ARTIFACTS,
  listRotatedAssets,
  NIGHTLY_RELEASE_TAG,
  NIGHTLY_STATE_ASSET,
  parseNightlyState,
  recordAvailability,
  recordPendingPlatform,
  renderNightlyNotes,
  serializeNightlyState,
} from "./nightly-release.mjs";
import { writeChecksums } from "./release-checksums.mjs";
import { collectAssets, uploadWithRetry } from "./upload-release-assets.mjs";

const DESKTOP_PLATFORMS = ["macos", "windows", "linux"];

const PLATFORM_MANIFESTS = {
  macos: "nightly-mac.yml",
  windows: "nightly.yml",
  linux: "nightly-linux.yml",
};

const LINUX_UNVERSIONED_APPIMAGE = "Paseo-nightly-x86_64.AppImage";
const LINUX_UNVERSIONED_CHECKSUM = "SHA256SUMS-nightly-linux.txt";

function defaultRunGh(args) {
  const command = process.platform === "win32" ? "gh.exe" : "gh";
  const result = spawnSync(command, args, {
    encoding: "utf8",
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

async function defaultMergeMacManifest(arm64Path, x64Path, outputPath) {
  const { mergeMacManifest } = await import("./merge-mac-manifest.mjs");
  return mergeMacManifest(arm64Path, x64Path, outputPath);
}

function defaultSleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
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

function isPlatformAsset(platform, version, fileName) {
  if (platform === "windows") {
    return (
      fileName.startsWith(`Paseo-Setup-${version}-`) ||
      fileName.startsWith(`Paseo-Setup-${version}.`)
    );
  }
  return fileName.startsWith(`Paseo-${version}-`);
}

function assertGhSuccess(result, description) {
  if (result.status !== 0) {
    const details = `${result.stdout}\n${result.stderr}`.trim();
    throw new Error(
      `${description} failed (exit ${result.status})${details ? `: ${details}` : ""}`,
    );
  }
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

async function stageDesktopBuilds({
  version,
  buildsDir,
  stagedDir,
  manifestsDir,
  mergeMacManifest,
}) {
  mkdirSync(manifestsDir, { recursive: true });
  for (const platform of DESKTOP_PLATFORMS) {
    mkdirSync(path.join(stagedDir, platform), { recursive: true });
  }

  const [macArm64Artifact, macX64Artifact] = DESKTOP_PLATFORM_ARTIFACTS.macos;
  const macArm64Manifest = path.join(buildsDir, macArm64Artifact, PLATFORM_MANIFESTS.macos);
  const macX64Manifest = path.join(buildsDir, macX64Artifact, PLATFORM_MANIFESTS.macos);
  if (existsSync(macArm64Manifest) && existsSync(macX64Manifest)) {
    for (const artifact of DESKTOP_PLATFORM_ARTIFACTS.macos) {
      copyMatchingFiles(path.join(buildsDir, artifact), path.join(stagedDir, "macos"), (name) =>
        isPlatformAsset("macos", version, name),
      );
    }
    await mergeMacManifest(
      macArm64Manifest,
      macX64Manifest,
      path.join(manifestsDir, PLATFORM_MANIFESTS.macos),
    );
  }

  for (const platform of ["windows", "linux"]) {
    const [artifact] = DESKTOP_PLATFORM_ARTIFACTS[platform];
    const manifestName = PLATFORM_MANIFESTS[platform];
    const sourceManifest = path.join(buildsDir, artifact, manifestName);
    if (!existsSync(sourceManifest)) {
      continue;
    }
    copyMatchingFiles(path.join(buildsDir, artifact), path.join(stagedDir, platform), (name) =>
      isPlatformAsset(platform, version, name),
    );
    copyFileSync(sourceManifest, path.join(manifestsDir, manifestName));
  }
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

// The download page links one unversioned Linux AppImage so electron-updater
// replaces it in place and preserves shortcuts and CLI symlinks. Delete the
// stale checksum before uploading the new copy and checksum, so a failure
// never pairs one build with another's checksum.
async function publishLinuxUnversionedDownload({
  version,
  tag,
  repo,
  stagedDir,
  downloadDir,
  runGh,
  uploadFiles,
  warn,
}) {
  try {
    mkdirSync(downloadDir, { recursive: true });
    const sourceAppImage = path.join(stagedDir, "linux", `Paseo-${version}-x86_64.AppImage`);
    const targetAppImage = path.join(downloadDir, LINUX_UNVERSIONED_APPIMAGE);
    const targetChecksum = path.join(downloadDir, LINUX_UNVERSIONED_CHECKSUM);
    copyFileSync(sourceAppImage, targetAppImage);
    await writeChecksums(downloadDir, LINUX_UNVERSIONED_CHECKSUM);
    runGh(["release", "delete-asset", tag, LINUX_UNVERSIONED_CHECKSUM, "--yes", "--repo", repo]);
    return (await uploadFiles([targetAppImage, targetChecksum])) === 0;
  } catch (error) {
    warn(
      `::warning::Failed to prepare or upload ${LINUX_UNVERSIONED_APPIMAGE}: ${formatError(error)}`,
    );
    return false;
  }
}

async function publishDesktopPlatform({
  platform,
  state,
  version,
  tag,
  repo,
  dirs,
  statePath,
  runGh,
  uploadFiles,
  now,
  warn,
}) {
  const platformStagedDir = path.join(dirs.staged, platform);
  const manifestPath = path.join(dirs.manifests, PLATFORM_MANIFESTS[platform]);

  await writeChecksums(platformStagedDir, `SHA256SUMS-${version}-${platform}.txt`);
  const assets = collectAssets(platformStagedDir);
  if (assets.length === 0 || (await uploadFiles(assets)) !== 0) {
    return null;
  }

  const recorded = recordAvailability(state, { version, platform, at: now() });
  // A late or retried build never replaces the files of a newer one.
  if (recorded.becomesHead) {
    if ((await uploadFiles([manifestPath])) !== 0) {
      // Leave `state` unchanged so nightly.json stays aligned with the live feed.
      return null;
    }
    if (
      platform === "linux" &&
      !(await publishLinuxUnversionedDownload({
        version,
        tag,
        repo,
        stagedDir: dirs.staged,
        downloadDir: dirs.download,
        runGh,
        uploadFiles,
        warn,
      }))
    ) {
      warn(
        "::warning::The Linux download still serves the previous Nightly. Installs from it update on first launch.",
      );
    }
  }

  writeFileSync(statePath, serializeNightlyState(recorded.state));
  // Upload the record with each platform so it moves with the update feed.
  if ((await uploadFiles([statePath])) !== 0) {
    warn(`::warning::The record did not upload after ${platform}. The next upload carries it.`);
  }
  return recorded.state;
}

function updateNotesAndRotateAssets({ state, tag, repo, nightlyDir, runGh }) {
  const notesPath = path.join(nightlyDir, "notes.md");
  writeFileSync(notesPath, renderNightlyNotes(state, { repository: repo }));
  assertGhSuccess(
    runGh(["release", "edit", tag, "--notes-file", notesPath, "--repo", repo]),
    "Updating Nightly release notes",
  );

  const viewResult = runGh([
    "release",
    "view",
    tag,
    "--json",
    "assets",
    "--jq",
    ".assets[].name",
    "--repo",
    repo,
  ]);
  assertGhSuccess(viewResult, "Listing Nightly release assets");

  const assetNames = viewResult.stdout
    .split("\n")
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of listRotatedAssets(state, assetNames)) {
    assertGhSuccess(
      runGh(["release", "delete-asset", tag, name, "--yes", "--repo", repo]),
      `Deleting rotated asset ${name}`,
    );
  }
}

async function publishAllDesktopPlatforms({
  requestedPlatforms,
  state,
  version,
  tag,
  repo,
  dirs,
  statePath,
  runGh,
  uploadFiles,
  now,
  log,
  warn,
}) {
  let current = state;
  for (const platform of DESKTOP_PLATFORMS) {
    const manifestPath = path.join(dirs.manifests, PLATFORM_MANIFESTS[platform]);
    if (!requestedPlatforms.has(platform)) {
      log(`${platform} already offers Nightly ${version}. Its files stay as published.`);
      continue;
    }
    if (!existsSync(manifestPath)) {
      warn(`::warning::${platform} is not available in Nightly ${version}.`);
      continue;
    }
    let nextState = null;
    try {
      nextState = await publishDesktopPlatform({
        platform,
        state: current,
        version,
        tag,
        repo,
        dirs,
        statePath,
        runGh,
        uploadFiles,
        now,
        warn,
      });
    } catch (error) {
      warn(`::warning::${platform} publish threw an error: ${formatError(error)}`);
      nextState = null;
    }
    if (nextState) {
      current = nextState;
    } else {
      warn(
        `::warning::${platform} failed to publish Nightly ${version} and keeps its previous Nightly.`,
      );
    }
  }
  return current;
}

function recordNpmAvailability({
  requestedPlatforms,
  npmResult,
  state,
  version,
  statePath,
  now,
  log,
  warn,
}) {
  if (!requestedPlatforms.has("npm")) {
    log(`npm already offers Nightly ${version}.`);
    return state;
  }
  if (npmResult !== "success") {
    warn(`::warning::npm did not publish Nightly ${version}.`);
    return state;
  }
  const nextState = recordAvailability(state, { version, platform: "npm", at: now() }).state;
  writeFileSync(statePath, serializeNightlyState(nextState));
  return nextState;
}

async function publishAndroidPlatform({
  requestedPlatforms,
  androidRunId,
  state,
  version,
  repo,
  dirs,
  statePath,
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
      warn(
        `::warning::android failed to publish Nightly ${version} and keeps its previous Nightly.`,
      );
      return state;
    }

    const nextState = recordAvailability(state, { version, platform: "android", at: now() }).state;
    writeFileSync(statePath, serializeNightlyState(nextState));
    if ((await uploadFiles([statePath])) !== 0) {
      warn("::warning::The record did not upload after android. The next upload carries it.");
    }
    log(`Published Android Nightly ${version}.`);
    return nextState;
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
  statePath,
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

  if (changed) {
    writeFileSync(statePath, serializeNightlyState(current));
  }
  return { state: current, changed };
}

const DEFAULT_PUBLISH_DEPS = {
  runGh: defaultRunGh,
  mergeMacManifest: defaultMergeMacManifest,
  sleep: defaultSleep,
  now: () => new Date(),
  log: console.log,
  warn: console.warn,
  uploadAttempts: 5,
  uploadBackoffMs: 15_000,
};

export async function publishNightlyRelease(options, deps = {}) {
  const {
    repo,
    tag = NIGHTLY_RELEASE_TAG,
    version,
    platforms,
    desktopRunId = "",
    androidRunId = "",
    iosResultJson = "",
    npmResult = "skipped",
    workDir = process.cwd(),
  } = options;
  const { runGh, mergeMacManifest, sleep, now, log, warn, uploadAttempts, uploadBackoffMs } = {
    ...DEFAULT_PUBLISH_DEPS,
    ...deps,
  };

  if (tag !== NIGHTLY_RELEASE_TAG) {
    throw new Error(
      `Refusing to publish Nightly assets to "${tag}". Expected "${NIGHTLY_RELEASE_TAG}".`,
    );
  }

  const requestedPlatforms = new Set(
    Array.isArray(platforms)
      ? platforms
      : String(platforms ?? "")
          .split(/\s+/)
          .filter(Boolean),
  );
  const isBackfillOnly = !version && requestedPlatforms.size === 0;
  const dirs = {
    nightly: path.join(workDir, "nightly"),
    builds: path.join(workDir, "builds"),
    staged: path.join(workDir, "staged"),
    manifests: path.join(workDir, "manifests"),
    download: path.join(workDir, "download"),
  };
  const statePath = path.join(dirs.nightly, NIGHTLY_STATE_ASSET);

  mkdirSync(dirs.nightly, { recursive: true });
  assertGhSuccess(
    runGh([
      "release",
      "download",
      tag,
      "--pattern",
      NIGHTLY_STATE_ASSET,
      "--dir",
      dirs.nightly,
      "--repo",
      repo,
    ]),
    `Downloading ${NIGHTLY_STATE_ASSET}`,
  );

  const uploadFiles = (files) =>
    uploadWithRetry(
      { release: tag, files, repo },
      {
        attempts: uploadAttempts,
        backoffMs: uploadBackoffMs,
        sleep,
        upload: ({ release, file, repo: targetRepo }) => {
          const result = runGh([
            "release",
            "upload",
            release,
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

  let state = parseNightlyState(readFileSync(statePath, "utf8"));
  if (isBackfillOnly) {
    const iosOutcome = applyIosWorkflowResult({
      requestedPlatforms,
      iosResultJson,
      state,
      version: "",
      statePath,
      now,
      log,
      warn,
    });
    if (!iosOutcome.changed) {
      log("No pending iOS TestFlight approvals to backfill.");
      return { state: iosOutcome.state };
    }
    if ((await uploadFiles([statePath])) !== 0) {
      throw new Error(`Failed to upload ${NIGHTLY_STATE_ASSET} to ${tag}.`);
    }
    updateNotesAndRotateAssets({
      state: iosOutcome.state,
      tag,
      repo,
      nightlyDir: dirs.nightly,
      runGh,
    });
    return { state: iosOutcome.state };
  }

  downloadDesktopArtifacts({ desktopRunId, buildsDir: dirs.builds, repo, runGh, log });
  await stageDesktopBuilds({
    version,
    buildsDir: dirs.builds,
    stagedDir: dirs.staged,
    manifestsDir: dirs.manifests,
    mergeMacManifest,
  });

  state = await publishAllDesktopPlatforms({
    requestedPlatforms,
    state,
    version,
    tag,
    repo,
    dirs,
    statePath,
    runGh,
    uploadFiles,
    now,
    log,
    warn,
  });
  state = recordNpmAvailability({
    requestedPlatforms,
    npmResult,
    state,
    version,
    statePath,
    now,
    log,
    warn,
  });
  state = await publishAndroidPlatform({
    requestedPlatforms,
    androidRunId,
    state,
    version,
    repo,
    dirs,
    statePath,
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
    statePath,
    now,
    log,
    warn,
  }).state;

  if ((await uploadFiles([statePath])) !== 0) {
    throw new Error(`Failed to upload ${NIGHTLY_STATE_ASSET} to ${tag}.`);
  }

  updateNotesAndRotateAssets({ state, tag, repo, nightlyDir: dirs.nightly, runGh });
  return { state };
}

function parseOptions(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!flag.startsWith("--")) {
      throw new Error(`Unexpected argument "${flag}".`);
    }
    options[flag.slice(2)] = argv[index + 1] ?? "";
  }
  return options;
}

function requireOption(options, name) {
  const value = options[name];
  if (!value) {
    throw new Error(`Missing --${name}.`);
  }
  return value;
}

if (isMainModule(import.meta.url)) {
  const options = parseOptions(process.argv.slice(2));
  const version = options.version ?? "";
  const platforms = options.platforms ?? "";
  const iosResultJson = options["ios-result-json"] ?? "";
  if (!version && !iosResultJson) {
    throw new Error("Missing --version.");
  }
  await publishNightlyRelease({
    repo: requireOption(options, "repo"),
    tag: options.tag || NIGHTLY_RELEASE_TAG,
    version,
    platforms,
    desktopRunId: options["desktop-run"] ?? "",
    androidRunId: options["android-run"] ?? "",
    iosResultJson,
    npmResult: options["npm-result"] || "skipped",
  });
}
