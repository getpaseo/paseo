// Eligibility verification, clean staging, atomic upload, and older-set
// pruning for automatic GPUI NATIVE-EXPERIMENTAL builds attached to 0.0.0-nightly.
// Leaves nightly.json, release notes, tags, and core Nightly assets untouched.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { isMainModule } from "./is-main-module.mjs";
import { defaultRunGh, defaultSleep, parseOptions, requireOption } from "./nightly-cli-utils.mjs";
import { NIGHTLY_PLATFORMS, NIGHTLY_RELEASE_TAG, parseNightlyState } from "./nightly-release.mjs";
import { writeChecksums } from "./release-checksums.mjs";
import {
  compareReleaseVersions,
  NIGHTLY_VERSION_SOURCE,
  parseReleaseVersion,
} from "./release-version-utils.mjs";
import { uploadWithRetry } from "./upload-release-assets.mjs";

export const GPUI_EXPERIMENTAL_PREFIX = "Paseo-GPUI-NATIVE-EXPERIMENTAL";
const EXPECTED_REPO = "getpaseo/paseo";
const EXPECTED_WORKFLOW_PATH = ".github/workflows/nightly.yml";
const RAW_MACOS_DMG = "Paseo-GPUI-experimental-macos-arm64.dmg";
const RAW_MACOS_SUMS = "SHA256SUMS-gpui-experimental-macos-arm64.txt";
const RAW_LINUX_TAR = "paseo-gpui-experimental-linux-x64.tar.gz";
const RAW_LINUX_SUMS = "SHA256SUMS-gpui-experimental-linux-x64.txt";
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const NIGHTLY_VERSION_EXACT_PATTERN = new RegExp(`^${NIGHTLY_VERSION_SOURCE}$`);
const SUM_LINE_PATTERN = /^(?<hash>[0-9a-f]{64})  (?<file>[^\s/\\][^/\\]*)$/i;
const REMOTE_DIGEST_PATTERN = /^sha256:(?<hash>[0-9a-f]{64})$/i;
const GPUI_NIGHTLY_ASSET_PATTERN = new RegExp(
  `^${GPUI_EXPERIMENTAL_PREFIX}-(?:macOS-arm64-(?<dmg>${NIGHTLY_VERSION_SOURCE})\\.dmg|Linux-x64-(?<tarGz>${NIGHTLY_VERSION_SOURCE})\\.tar\\.gz|SHA256SUMS-(?<checksums>${NIGHTLY_VERSION_SOURCE})\\.txt)$`,
);

function assertNightlyVersion(version) {
  const parsed = parseReleaseVersion(String(version ?? ""));
  if (!parsed.isNightly) {
    throw new Error(`${version} is not a Nightly version.`);
  }
  return parsed.version;
}

/** Exact release asset filenames allowed on 0.0.0-nightly for a Nightly version. */
export function gpuiNightlyAssetNames(version) {
  const normalized = assertNightlyVersion(version);
  return {
    dmg: `${GPUI_EXPERIMENTAL_PREFIX}-macOS-arm64-${normalized}.dmg`,
    tarGz: `${GPUI_EXPERIMENTAL_PREFIX}-Linux-x64-${normalized}.tar.gz`,
    checksums: `${GPUI_EXPERIMENTAL_PREFIX}-SHA256SUMS-${normalized}.txt`,
  };
}

/** Parses the Nightly version from one of the three owned GPUI release asset names, or null. */
export function parseGpuiNightlyAssetVersion(assetName) {
  const groups = String(assetName ?? "").match(GPUI_NIGHTLY_ASSET_PATTERN)?.groups;
  const candidate = groups?.dmg ?? groups?.tarGz ?? groups?.checksums;
  if (!candidate) {
    return null;
  }
  return assertNightlyVersion(candidate);
}

/** Returns strictly older GPUI experimental assets (including orphaned partials) to delete by ID. */
export function listPrunedGpuiAssets(assets, currentVersion) {
  const current = assertNightlyVersion(currentVersion);
  return assets.filter((asset) => {
    const assetVersion = parseGpuiNightlyAssetVersion(asset?.name);
    return assetVersion !== null && compareReleaseVersions(assetVersion, current) < 0;
  });
}

function isNotFoundGhError(result) {
  return /\b404\b|not found/i.test(`${result.stdout}\n${result.stderr}`);
}

function ghError(result, description) {
  const details = `${result.stdout}\n${result.stderr}`.trim();
  const error = new Error(
    `${description} failed (exit ${result.status})${details ? `: ${details}` : ""}`,
  );
  error.notFound = isNotFoundGhError(result);
  return error;
}

function ghApiJson(runGh, endpoint) {
  const result = runGh(["api", endpoint]);
  if (result.status !== 0) {
    throw ghError(result, `gh api ${endpoint}`);
  }
  return JSON.parse(result.stdout);
}

function ghApiPaginated({ runGh, baseEndpoint, extractItems = (payload) => payload }) {
  const items = [];
  const separator = baseEndpoint.includes("?") ? "&" : "?";
  for (let page = 1; ; page += 1) {
    const payload = ghApiJson(runGh, `${baseEndpoint}${separator}per_page=100&page=${page}`);
    const pageItems = extractItems(payload);
    if (!Array.isArray(pageItems)) {
      throw new Error(`Expected array response from ${baseEndpoint} page ${page}.`);
    }
    items.push(...pageItems);
    if (pageItems.length < 100) {
      return items;
    }
  }
}

function downloadNightlyState({ runGh, repo, tag }) {
  const tempDir = mkdtempSync(path.join(tmpdir(), "paseo-gpui-state-"));
  try {
    const result = runGh([
      "release",
      "download",
      tag,
      "--pattern",
      "nightly.json",
      "--dir",
      tempDir,
      "--repo",
      repo,
    ]);
    if (result.status !== 0) {
      if (isNotFoundGhError(result)) {
        return null;
      }
      throw ghError(result, `Downloading nightly.json from ${tag}`);
    }
    const content = readFileSync(path.join(tempDir, "nightly.json"), "utf8");
    return parseNightlyState(content);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function hasStandardNightlyPlatform(entry) {
  return NIGHTLY_PLATFORMS.some((platform) => entry?.platforms?.[platform] !== undefined);
}

function skipEligibility(reason) {
  return { eligible: false, version: "", commit: "", reason };
}

function validateUpstreamMetadata({
  repo,
  headRepo,
  workflowPath,
  requireWorkflowPath = false,
  headBranch,
  eventType,
  headSha,
  expectedRepo,
  expectedWorkflowPath,
  label,
}) {
  if (repo !== expectedRepo || headRepo !== expectedRepo) {
    return `${label} repository (${repo} / ${headRepo}) is not ${expectedRepo}.`;
  }
  if ((requireWorkflowPath || workflowPath) && workflowPath !== expectedWorkflowPath) {
    return `${label} workflow path "${workflowPath}" is not "${expectedWorkflowPath}".`;
  }
  if (headBranch !== "main") {
    return `${label} branch "${headBranch}" is not "main".`;
  }
  if (eventType !== "schedule" && eventType !== "workflow_dispatch") {
    return `${label} event "${eventType}" is not schedule or workflow_dispatch.`;
  }
  if (!FULL_SHA_PATTERN.test(String(headSha ?? ""))) {
    return `Invalid ${label.toLowerCase()} head SHA "${headSha}".`;
  }
  return null;
}

function fetchAndValidateUpstreamRun({ runGh, input, expectedRepo, expectedWorkflowPath }) {
  const attemptNumber = Number.parseInt(String(input.attempt ?? ""), 10);
  if (!input.runId || !Number.isInteger(attemptNumber) || attemptNumber < 1) {
    return { reason: `Invalid upstream runId "${input.runId}" or attempt "${input.attempt}".` };
  }

  const run = ghApiJson(runGh, `repos/${expectedRepo}/actions/runs/${input.runId}`);
  const runReason = validateUpstreamMetadata({
    repo: run?.repository?.full_name,
    headRepo: run?.head_repository?.full_name,
    workflowPath: run?.path,
    requireWorkflowPath: true,
    headBranch: run?.head_branch,
    eventType: run?.event,
    headSha: run?.head_sha,
    expectedRepo,
    expectedWorkflowPath,
    label: "API",
  });
  if (runReason) {
    return { reason: runReason };
  }
  if (run.head_sha.toLowerCase() !== input.eventHeadSha.toLowerCase()) {
    return { reason: "Upstream head SHA mismatch." };
  }
  return { run, attemptNumber };
}

function validateUpstreamAttemptJobs(jobs, run) {
  const planJob = jobs.find((job) => job?.name === "plan");
  const publishJob = jobs.find((job) => job?.name === "publish");
  if (planJob?.status !== "completed" || planJob?.conclusion !== "success") {
    return { reason: "Upstream Nightly plan job did not succeed." };
  }
  if (publishJob?.status !== "completed" || publishJob?.conclusion !== "success") {
    return { reason: "Upstream Nightly publish job did not succeed." };
  }
  const runStartedMs = Date.parse(run.run_started_at ?? "");
  const planStartedMs = Date.parse(planJob.started_at ?? "");
  const publishCompletedMs = Date.parse(publishJob.completed_at ?? "");
  const hasCompleteTimestamps =
    Number.isFinite(runStartedMs) &&
    Number.isFinite(planStartedMs) &&
    Number.isFinite(publishCompletedMs);
  if (!hasCompleteTimestamps) {
    return { reason: "Upstream attempt timestamps are incomplete." };
  }
  return {
    attemptStartMs: Math.max(runStartedMs, planStartedMs),
    publishCompletedMs,
  };
}

function validateEligibleNightlyEntry({ state, headSha, attemptWindow }) {
  if (!state || state.nightlies.length === 0) {
    return { reason: "nightly.json is missing or empty." };
  }
  const newest = state.nightlies.find(hasStandardNightlyPlatform);
  if (!newest) {
    return { reason: "No published Nightly with standard platforms found in nightly.json." };
  }
  if (typeof newest.version !== "string" || !NIGHTLY_VERSION_EXACT_PATTERN.test(newest.version)) {
    return { reason: `Newest published nightly.json version "${newest.version}" is invalid.` };
  }
  assertNightlyVersion(newest.version);
  if (
    !FULL_SHA_PATTERN.test(String(newest.commit ?? "")) ||
    newest.commit.toLowerCase() !== headSha.toLowerCase()
  ) {
    return {
      reason: `Newest Nightly commit ${newest.commit} does not match upstream head SHA ${headSha}.`,
    };
  }

  const newestCreatedMs = Date.parse(newest.createdAt ?? "");
  const isCreatedWithinAttempt =
    Number.isFinite(newestCreatedMs) &&
    newestCreatedMs >= attemptWindow.startMs &&
    newestCreatedMs <= attemptWindow.endMs;
  if (!isCreatedWithinAttempt) {
    return {
      reason: `Newest Nightly ${newest.version} (${newest.createdAt}) was not created within this run attempt.`,
    };
  }

  const createdInWindow = state.nightlies.filter((entry) => {
    const ms = Date.parse(entry?.createdAt ?? "");
    return Number.isFinite(ms) && ms >= attemptWindow.startMs && ms <= attemptWindow.endMs;
  });
  if (createdInWindow.length !== 1) {
    return {
      reason: `Expected exactly 1 Nightly created in attempt window, found ${createdInWindow.length}.`,
    };
  }

  return { entry: newest };
}

function fetchPublishedNightlyRelease(runGh, repo) {
  try {
    const release = ghApiJson(runGh, `repos/${repo}/releases/tags/${NIGHTLY_RELEASE_TAG}`);
    if (release?.draft !== false || release?.prerelease !== true) {
      return { reason: `Release ${NIGHTLY_RELEASE_TAG} is not a published prerelease.` };
    }
    return { release };
  } catch (error) {
    if (error.notFound) {
      return { reason: `Release ${NIGHTLY_RELEASE_TAG} does not exist yet.` };
    }
    throw error;
  }
}

/**
 * Verifies that a completed `Nightly` workflow_run published a brand-new Nightly
 * on `main` whose commit and creation timestamp match this exact run attempt.
 */
export async function checkGpuiNightlyEligibility(input, deps = {}) {
  const {
    runGh = defaultRunGh,
    expectedRepo = EXPECTED_REPO,
    expectedWorkflowPath = EXPECTED_WORKFLOW_PATH,
    clockSkewMs = 10_000,
  } = deps;

  const eventReason = validateUpstreamMetadata({
    repo: input.eventRepo,
    headRepo: input.eventHeadRepo,
    workflowPath: input.eventWorkflowPath,
    headBranch: input.eventHeadBranch,
    eventType: input.eventType,
    headSha: input.eventHeadSha,
    expectedRepo,
    expectedWorkflowPath,
    label: "Upstream",
  });
  if (eventReason) {
    return skipEligibility(eventReason);
  }

  const runCheck = fetchAndValidateUpstreamRun({
    runGh,
    input,
    expectedRepo,
    expectedWorkflowPath,
  });
  if (runCheck.reason) {
    return skipEligibility(runCheck.reason);
  }
  const { run, attemptNumber } = runCheck;

  const jobs = ghApiPaginated({
    runGh,
    baseEndpoint: `repos/${expectedRepo}/actions/runs/${input.runId}/attempts/${attemptNumber}/jobs`,
    extractItems: (payload) => payload?.jobs ?? [],
  });
  const jobCheck = validateUpstreamAttemptJobs(jobs, run);
  if (jobCheck.reason) {
    return skipEligibility(jobCheck.reason);
  }

  const releaseLookup = fetchPublishedNightlyRelease(runGh, expectedRepo);
  if (releaseLookup.reason) {
    return skipEligibility(releaseLookup.reason);
  }

  const state = downloadNightlyState({ runGh, repo: expectedRepo, tag: NIGHTLY_RELEASE_TAG });
  const entryCheck = validateEligibleNightlyEntry({
    state,
    headSha: run.head_sha,
    attemptWindow: {
      startMs: jobCheck.attemptStartMs - clockSkewMs,
      endMs: jobCheck.publishCompletedMs + clockSkewMs,
    },
  });
  if (entryCheck.reason) {
    return skipEligibility(entryCheck.reason);
  }

  return {
    eligible: true,
    version: entryCheck.entry.version,
    commit: entryCheck.entry.commit.toLowerCase(),
    releaseId: releaseLookup.release.id,
  };
}

function assertRegularFile(filePath) {
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(`Missing required regular file: ${filePath}`, { cause: error });
    }
    throw error;
  }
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
  const lines = readFileSync(sumsPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
  if (lines.length === 0) {
    throw new Error(`Checksum file is empty: ${sumsPath}`);
  }

  const entries = new Map();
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

  return entries;
}

async function verifyArtifactChecksums({ dir, sumsFileName, requiredAssetNames }) {
  if (!Array.isArray(requiredAssetNames) || requiredAssetNames.length === 0) {
    throw new Error(`Expected non-empty requiredAssetNames for ${sumsFileName}.`);
  }
  const entries = parseChecksumsFile(path.join(dir, sumsFileName));
  for (const name of requiredAssetNames) {
    if (!entries.has(name)) {
      throw new Error(`Checksum file ${sumsFileName} is missing entry for ${name}`);
    }
  }
  const hashes = {};
  const sizes = {};
  for (const [fileName, expectedHash] of entries) {
    const filePath = path.join(dir, fileName);
    sizes[fileName] = assertRegularFile(filePath);
    const actualHash = await sha256File(filePath);
    if (actualHash !== expectedHash) {
      throw new Error(
        `Checksum mismatch for ${fileName}: expected ${expectedHash}, got ${actualHash}`,
      );
    }
    hashes[fileName] = actualHash;
  }
  return { entries, hashes, sizes };
}

/**
 * Verifies an already-staged directory contains only the exact three regular
 * `Paseo-GPUI-NATIVE-EXPERIMENTAL-*` files and that `SHA256SUMS` matches both archives.
 */
export async function verifyStagedGpuiNightlyAssets({ stagedDir, version }) {
  const normalizedVersion = assertNightlyVersion(version);
  const names = gpuiNightlyAssetNames(normalizedVersion);
  const stagedEntries = readdirSync(stagedDir).sort();
  const expectedEntries = [names.dmg, names.tarGz, names.checksums].sort();
  if (
    stagedEntries.length !== expectedEntries.length ||
    stagedEntries.some((entry, idx) => entry !== expectedEntries[idx])
  ) {
    throw new Error(
      `Staged directory contains unexpected files: ${stagedEntries.join(", ")} (expected ${expectedEntries.join(", ")})`,
    );
  }

  const {
    entries: verifiedSums,
    hashes,
    sizes,
  } = await verifyArtifactChecksums({
    dir: stagedDir,
    sumsFileName: names.checksums,
    requiredAssetNames: [names.dmg, names.tarGz],
  });
  if (verifiedSums.size !== 2) {
    throw new Error(`Staged checksum file ${names.checksums} has unexpected entries.`);
  }

  const files = {
    dmg: path.join(stagedDir, names.dmg),
    tarGz: path.join(stagedDir, names.tarGz),
    checksums: path.join(stagedDir, names.checksums),
  };
  sizes[names.checksums] = assertRegularFile(files.checksums);
  hashes[names.checksums] = await sha256File(files.checksums);

  return { stagedDir, names, files, hashes, sizes };
}

/**
 * Verifies raw macOS + Linux artifact checksums, copies only the two deliverables
 * under `Paseo-GPUI-NATIVE-EXPERIMENTAL-*` names into a clean staging directory,
 * regenerates checksums, and asserts the exact three-file allowlist.
 */
export async function stageGpuiNightlyAssets({ macosDir, linuxDir, stagedDir, version }) {
  const normalizedVersion = assertNightlyVersion(version);
  const names = gpuiNightlyAssetNames(normalizedVersion);

  const rawMacDmg = path.join(macosDir, RAW_MACOS_DMG);
  const rawLinuxTar = path.join(linuxDir, RAW_LINUX_TAR);
  assertRegularFile(rawMacDmg);
  assertRegularFile(rawLinuxTar);
  await verifyArtifactChecksums({
    dir: macosDir,
    sumsFileName: RAW_MACOS_SUMS,
    requiredAssetNames: [RAW_MACOS_DMG],
  });
  await verifyArtifactChecksums({
    dir: linuxDir,
    sumsFileName: RAW_LINUX_SUMS,
    requiredAssetNames: [RAW_LINUX_TAR],
  });

  rmSync(stagedDir, { recursive: true, force: true });
  mkdirSync(stagedDir, { recursive: true });

  copyFileSync(rawMacDmg, path.join(stagedDir, names.dmg));
  copyFileSync(rawLinuxTar, path.join(stagedDir, names.tarGz));
  await writeChecksums(stagedDir, names.checksums);

  return verifyStagedGpuiNightlyAssets({ stagedDir, version: normalizedVersion });
}

/** Streams remote release asset bytes through SHA-256 without buffering in memory. */
export async function defaultHashRemoteAsset({ repo, asset, command, prefixArgs = [] }) {
  const ghCommand = command ?? (process.platform === "win32" ? "gh.exe" : "gh");
  return new Promise((resolve, reject) => {
    const child = spawn(
      ghCommand,
      [
        ...prefixArgs,
        "api",
        `repos/${repo}/releases/assets/${asset.id}`,
        "-H",
        "Accept: application/octet-stream",
      ],
      { shell: !command && process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] },
    );
    const hash = createHash("sha256");
    let size = 0;
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      hash.update(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(chunk);
    });
    child.on("error", (error) => {
      reject(error);
    });
    child.on("close", (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(
          new Error(
            `Downloading asset ${asset.name} (${asset.id}) failed (exit ${code})${stderr ? `: ${stderr}` : ""}`,
          ),
        );
        return;
      }
      resolve({ hash: hash.digest("hex"), size });
    });
  });
}

async function resolveRemoteAssetDigest({ asset, repo, runGh, hashRemoteAsset }) {
  const match = String(asset.digest ?? "").match(REMOTE_DIGEST_PATTERN);
  if (match?.groups?.hash) {
    return { hash: match.groups.hash.toLowerCase(), size: asset.size };
  }
  return hashRemoteAsset(asset, { repo, runGh });
}

async function assertRemoteAssetMatchesLocal({
  asset,
  localHash,
  localSize,
  repo,
  runGh,
  hashRemoteAsset,
}) {
  if (asset.state && asset.state !== "uploaded") {
    throw new Error(
      `Remote asset ${asset.name} (${asset.id}) is incomplete (state=${asset.state}).`,
    );
  }
  if (typeof asset.size === "number" && asset.size !== localSize) {
    throw new Error(
      `Remote asset conflict for ${asset.name}: size ${asset.size} != local ${localSize}.`,
    );
  }
  const remote = await resolveRemoteAssetDigest({
    asset,
    repo,
    runGh,
    hashRemoteAsset,
  });
  if (remote.size !== localSize || remote.hash !== localHash) {
    throw new Error(
      `Remote asset conflict for ${asset.name}: digest ${remote.hash} != local ${localHash}.`,
    );
  }
}

function listReleaseAssets({ runGh, repo, releaseId }) {
  return ghApiPaginated({ runGh, baseEndpoint: `repos/${repo}/releases/${releaseId}/assets` });
}

function deleteAssetById({ runGh, repo, assetId, ignoreNotFound = false }) {
  const result = runGh(["api", `repos/${repo}/releases/assets/${assetId}`, "-X", "DELETE"]);
  if (result.status !== 0) {
    if (ignoreNotFound && isNotFoundGhError(result)) {
      return false;
    }
    throw ghError(result, `Deleting release asset ${assetId}`);
  }
  return true;
}

function cleanupAssetsWithMatcher({ runGh, repo, releaseId, shouldDelete, warn, failureContext }) {
  try {
    const currentAssets = listReleaseAssets({ runGh, repo, releaseId });
    for (const asset of currentAssets) {
      if (shouldDelete(asset)) {
        deleteAssetById({ runGh, repo, assetId: asset.id, ignoreNotFound: true });
      }
    }
  } catch (cleanupError) {
    warn(`::warning::${failureContext}: ${cleanupError.message}`);
  }
}

function collectPreExistingTargetAssets(existingAssets, targetNameSet) {
  const existingTargets = new Map();
  const preExistingIds = new Set();
  for (const asset of existingAssets) {
    if (!targetNameSet.has(asset?.name)) {
      continue;
    }
    if (existingTargets.has(asset.name)) {
      throw new Error(`Duplicate remote asset found for ${asset.name}.`);
    }
    existingTargets.set(asset.name, asset);
    preExistingIds.add(asset.id);
  }
  return { existingTargets, preExistingIds };
}

function isIncompleteAttemptPartial(asset, { targetNameSet, preExistingIds, createdIds }) {
  const isTargetAsset = targetNameSet.has(asset?.name);
  const isTrackedAsset = preExistingIds.has(asset?.id) || createdIds.has(asset?.id);
  const isIncomplete = asset?.state !== "uploaded";
  return isTargetAsset && !isTrackedAsset && isIncomplete;
}

function rollbackCreatedAssets({
  runGh,
  repo,
  releaseId,
  targetNameSet,
  preExistingIds,
  createdIds,
  warn,
}) {
  for (const assetId of createdIds) {
    try {
      deleteAssetById({ runGh, repo, assetId, ignoreNotFound: true });
    } catch (deleteError) {
      warn(`::warning::Failed while rolling back created asset ${assetId}: ${deleteError.message}`);
    }
  }
  cleanupAssetsWithMatcher({
    runGh,
    repo,
    releaseId,
    shouldDelete: (asset) =>
      isIncompleteAttemptPartial(asset, { targetNameSet, preExistingIds, createdIds }),
    warn,
    failureContext: "Failed while cleaning up partial GPUI assets",
  });
}

function resolveUploadBaseUrl({ release, repo }) {
  const templated = String(release?.upload_url ?? "").trim();
  if (templated) {
    return templated.replace(/\{[^}]*\}$/, "");
  }
  return `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets`;
}

function uploadSingleReleaseAsset({ runGh, uploadBaseUrl, file, fileName }) {
  return runGh([
    "api",
    `${uploadBaseUrl}?name=${encodeURIComponent(fileName)}`,
    "-X",
    "POST",
    "-H",
    "Content-Type: application/octet-stream",
    "--input",
    file,
  ]);
}

function isNameConflictUpload(result) {
  return /\b422\b|already[_\s]+exists/i.test(`${result.stdout}\n${result.stderr}`);
}

async function reconcileFailedUploadAttempt({
  runGh,
  repo,
  releaseId,
  fileName,
  uploadResult,
  preExistingIds,
  createdIds,
  localHash,
  localSize,
  hashRemoteAsset,
  warn,
}) {
  let currentAssets;
  try {
    currentAssets = listReleaseAssets({ runGh, repo, releaseId });
  } catch (cleanupError) {
    warn(`::warning::Failed while inspecting partial asset ${fileName}: ${cleanupError.message}`);
    return { matchedRemoteId: null, ownedByAttempt: false };
  }

  for (const asset of currentAssets) {
    const matchesFile = asset?.name === fileName;
    const isTrackedAsset = preExistingIds.has(asset?.id) || createdIds.has(asset?.id);
    if (!matchesFile || isTrackedAsset) {
      continue;
    }
    if (asset.state !== "uploaded") {
      try {
        deleteAssetById({ runGh, repo, assetId: asset.id, ignoreNotFound: true });
      } catch (cleanupError) {
        warn(
          `::warning::Failed while cleaning up partial asset ${fileName}: ${cleanupError.message}`,
        );
      }
      continue;
    }
    // Completed asset already exists remotely (e.g. dropped response after server save, or
    // concurrent writer conflict). Verify integrity without deleting a conflicting file.
    await assertRemoteAssetMatchesLocal({
      asset,
      localHash,
      localSize,
      repo,
      runGh,
      hashRemoteAsset,
    });
    // HTTP 422 indicates another writer created it first; non-422 errors after upload imply a
    // dropped response on our own saved asset so rollback must own cleanup if siblings fail.
    return {
      matchedRemoteId: asset.id,
      ownedByAttempt: !isNameConflictUpload(uploadResult),
    };
  }

  return { matchedRemoteId: null, ownedByAttempt: false };
}

async function uploadAndVerifyTargets({
  tag,
  repo,
  releaseId,
  uploadBaseUrl,
  stagedDir,
  orderedUploadNames,
  missingNames,
  preExistingIds,
  staged,
  deps,
}) {
  const { runGh, hashRemoteAsset, sleep, warn, uploadAttempts, uploadBackoffMs } = deps;
  const targetNameSet = new Set(orderedUploadNames);
  const createdIds = new Set();

  try {
    const exitCode = await uploadWithRetry(
      {
        release: tag,
        files: missingNames.map((name) => path.join(stagedDir, name)),
        repo,
      },
      {
        attempts: uploadAttempts,
        backoffMs: uploadBackoffMs,
        sleep,
        upload: async ({ file, repo: targetRepo }) => {
          const fileName = path.basename(file);
          const result = uploadSingleReleaseAsset({ runGh, uploadBaseUrl, file, fileName });
          if (result.status === 0) {
            const uploadedAsset = JSON.parse(result.stdout || "{}");
            if (!Number.isInteger(uploadedAsset?.id) || uploadedAsset.id <= 0) {
              throw new Error(`Upload response for ${fileName} did not include a valid asset id.`);
            }
            createdIds.add(uploadedAsset.id);
            return 0;
          }

          if (result.stderr?.trim()) {
            warn(`Uploading ${fileName} failed: ${result.stderr.trim()}`);
          }
          const reconciled = await reconcileFailedUploadAttempt({
            runGh,
            repo: targetRepo,
            releaseId,
            fileName,
            uploadResult: result,
            preExistingIds,
            createdIds,
            localHash: staged.hashes[fileName],
            localSize: staged.sizes[fileName],
            hashRemoteAsset,
            warn,
          });
          if (reconciled.matchedRemoteId !== null) {
            if (reconciled.ownedByAttempt) {
              createdIds.add(reconciled.matchedRemoteId);
            }
            return 0;
          }
          return result.status;
        },
      },
    );
    if (exitCode !== 0) {
      throw new Error(`Failed to upload GPUI Nightly assets to ${tag} (exit ${exitCode}).`);
    }

    const postUploadAssets = listReleaseAssets({ runGh, repo, releaseId });
    for (const name of orderedUploadNames) {
      const remote = postUploadAssets.find((asset) => asset?.name === name);
      if (!remote) {
        throw new Error(`Post-upload verification failed: missing ${name} on ${tag}.`);
      }
      await assertRemoteAssetMatchesLocal({
        asset: remote,
        localHash: staged.hashes[name],
        localSize: staged.sizes[name],
        repo,
        runGh,
        hashRemoteAsset,
      });
    }
    return [...missingNames];
  } catch (error) {
    rollbackCreatedAssets({
      runGh,
      repo,
      releaseId,
      targetNameSet,
      preExistingIds,
      createdIds,
      warn,
    });
    throw error;
  }
}

function findStaleUploadReason({ state, existingAssets, normalizedVersion, normalizedCommit }) {
  const newest = state?.nightlies?.find(hasStandardNightlyPlatform);
  const hasMatchingVersion = newest?.version === normalizedVersion;
  const hasMatchingCommit = String(newest?.commit ?? "").toLowerCase() === normalizedCommit;
  if (!newest || !hasMatchingVersion || !hasMatchingCommit) {
    return `Skipping GPUI upload for ${normalizedVersion}: nightly.json newest published entry is ${newest?.version ?? "missing"} (${newest?.commit ?? "none"}).`;
  }
  const newerAsset = existingAssets.find((asset) => {
    const assetVersion = parseGpuiNightlyAssetVersion(asset?.name);
    return assetVersion !== null && compareReleaseVersions(assetVersion, normalizedVersion) > 0;
  });
  if (newerAsset) {
    return `Skipping GPUI upload for ${normalizedVersion}: release already has newer asset ${newerAsset.name}.`;
  }
  return null;
}

/**
 * Stages, re-verifies the target Nightly release and commit, uploads the exact
 * three GPUI NATIVE-EXPERIMENTAL assets (checksums last, without --clobber),
 * verifies remote hashes, rolls back only newly created IDs on error, and prunes
 * strictly older GPUI experimental sets by ID after verified success.
 */
export async function publishGpuiNightly(options, deps = {}) {
  const {
    repo = EXPECTED_REPO,
    tag = NIGHTLY_RELEASE_TAG,
    version,
    commit,
    macosDir,
    linuxDir,
    stagedDir,
  } = options;
  const resolvedDeps = {
    runGh: defaultRunGh,
    hashRemoteAsset: (asset, ctx) => defaultHashRemoteAsset({ repo: ctx.repo, asset }),
    sleep: defaultSleep,
    log: console.log,
    warn: console.warn,
    ...deps,
  };
  const { runGh, hashRemoteAsset, log, warn } = resolvedDeps;

  if (tag !== NIGHTLY_RELEASE_TAG) {
    throw new Error(
      `Refusing to publish GPUI Nightly assets to "${tag}". Expected "${NIGHTLY_RELEASE_TAG}".`,
    );
  }
  const normalizedVersion = assertNightlyVersion(version);
  if (!FULL_SHA_PATTERN.test(String(commit ?? ""))) {
    throw new Error(`Invalid commit SHA "${commit}".`);
  }
  const normalizedCommit = commit.toLowerCase();

  if (Boolean(macosDir) !== Boolean(linuxDir)) {
    throw new Error("Provide both macosDir and linuxDir, or only stagedDir.");
  }
  let staged;
  if (macosDir) {
    staged = await stageGpuiNightlyAssets({
      macosDir,
      linuxDir,
      stagedDir,
      version: normalizedVersion,
    });
  } else {
    staged = await verifyStagedGpuiNightlyAssets({
      stagedDir,
      version: normalizedVersion,
    });
  }
  const orderedUploadNames = [staged.names.dmg, staged.names.tarGz, staged.names.checksums];

  const release = ghApiJson(runGh, `repos/${repo}/releases/tags/${tag}`);
  if (release?.draft !== false || release?.prerelease !== true) {
    throw new Error(`Target release ${tag} is not a published prerelease.`);
  }
  const state = downloadNightlyState({ runGh, repo, tag });
  const existingAssets = listReleaseAssets({ runGh, repo, releaseId: release.id });
  const staleReason = findStaleUploadReason({
    state,
    existingAssets,
    normalizedVersion,
    normalizedCommit,
  });
  if (staleReason) {
    warn(`::warning::${staleReason}`);
    return { status: "skipped_stale", reason: staleReason, releaseId: release.id };
  }

  const { existingTargets, preExistingIds } = collectPreExistingTargetAssets(
    existingAssets,
    new Set(orderedUploadNames),
  );
  for (const [name, asset] of existingTargets) {
    await assertRemoteAssetMatchesLocal({
      asset,
      localHash: staged.hashes[name],
      localSize: staged.sizes[name],
      repo,
      runGh,
      hashRemoteAsset,
    });
  }

  const missingNames = orderedUploadNames.filter((name) => !existingTargets.has(name));
  let uploaded = [];
  if (missingNames.length > 0) {
    uploaded = await uploadAndVerifyTargets({
      tag,
      repo,
      releaseId: release.id,
      uploadBaseUrl: resolveUploadBaseUrl({ release, repo }),
      stagedDir,
      orderedUploadNames,
      missingNames,
      preExistingIds,
      staged,
      deps: resolvedDeps,
    });
  }

  const verifiedAssets = listReleaseAssets({ runGh, repo, releaseId: release.id });
  const pruned = [];
  for (const asset of listPrunedGpuiAssets(verifiedAssets, normalizedVersion)) {
    if (deleteAssetById({ runGh, repo, assetId: asset.id, ignoreNotFound: true })) {
      pruned.push({ id: asset.id, name: asset.name });
    }
  }

  if (missingNames.length === 0) {
    log(
      `Verified identical GPUI Nightly assets for ${normalizedVersion}; pruned ${pruned.length} older asset(s).`,
    );
  } else {
    log(
      `Published ${uploaded.length} GPUI Nightly asset(s) for ${normalizedVersion}; pruned ${pruned.length} older asset(s).`,
    );
  }

  return {
    status: missingNames.length === 0 ? "already_present" : "uploaded",
    releaseId: release.id,
    version: normalizedVersion,
    uploaded,
    pruned,
  };
}

function writeOutputs(outputs) {
  for (const [key, value] of Object.entries(outputs)) {
    const sanitized = String(value).replace(/[\r\n]+/g, " ");
    process.stdout.write(`${key}=${sanitized}\n`);
  }
}

async function runCommand(command, options) {
  switch (command) {
    case "eligibility": {
      const result = await checkGpuiNightlyEligibility({
        runId: requireOption(options, "run-id"),
        attempt: requireOption(options, "attempt"),
        eventRepo: requireOption(options, "event-repo"),
        eventHeadRepo: options["event-head-repo"] ?? "",
        eventWorkflowPath: options["event-workflow-path"] ?? "",
        eventHeadBranch: options["event-head-branch"] ?? "",
        eventType: options["event-type"] ?? "",
        eventHeadSha: options["event-head-sha"] ?? "",
      });
      writeOutputs({
        eligible: result.eligible ? "true" : "false",
        version: result.version,
        commit: result.commit,
        reason: result.reason ?? "",
      });
      return;
    }
    case "stage": {
      const staged = await stageGpuiNightlyAssets({
        macosDir: requireOption(options, "macos-dir"),
        linuxDir: requireOption(options, "linux-dir"),
        stagedDir: requireOption(options, "staged-dir"),
        version: requireOption(options, "version"),
      });
      const checksumContent = readFileSync(staged.files.checksums, "utf8");
      process.stdout.write(checksumContent);
      return;
    }
    case "publish": {
      await publishGpuiNightly({
        repo: requireOption(options, "repo"),
        tag: options.tag || NIGHTLY_RELEASE_TAG,
        version: requireOption(options, "version"),
        commit: requireOption(options, "commit"),
        macosDir: options["macos-dir"],
        linuxDir: options["linux-dir"],
        stagedDir: requireOption(options, "staged-dir"),
      });
      return;
    }
    default:
      throw new Error(`Unknown command "${command}".`);
  }
}

if (isMainModule(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  await runCommand(command, parseOptions(rest));
}
