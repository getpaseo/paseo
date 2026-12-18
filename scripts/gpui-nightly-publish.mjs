// Eligibility verification, clean staging, atomic upload, and older-set
// pruning for automatic GPUI NATIVE-EXPERIMENTAL builds attached to 0.0.0-nightly.
// Leaves nightly.json, release notes, tags, and core Nightly assets untouched.
import { spawnSync } from "node:child_process";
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
import { NIGHTLY_PLATFORMS, NIGHTLY_RELEASE_TAG, parseNightlyState } from "./nightly-release.mjs";
import { writeChecksums } from "./release-checksums.mjs";
import {
  compareReleaseVersions,
  NIGHTLY_VERSION_SOURCE,
  parseReleaseVersion,
} from "./release-version-utils.mjs";

export const GPUI_EXPERIMENTAL_PREFIX = "Paseo-GPUI-NATIVE-EXPERIMENTAL";
const EXPECTED_REPO = "getpaseo/paseo";
const EXPECTED_WORKFLOW_PATH = ".github/workflows/nightly.yml";
const RAW_MACOS_DMG = "Paseo-GPUI-experimental-macos-arm64.dmg";
const RAW_MACOS_SUMS = "SHA256SUMS-gpui-experimental-macos-arm64.txt";
const RAW_LINUX_TAR = "paseo-gpui-experimental-linux-x64.tar.gz";
const RAW_LINUX_SUMS = "SHA256SUMS-gpui-experimental-linux-x64.txt";
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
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
  try {
    return assertNightlyVersion(candidate);
  } catch {
    return null;
  }
}

/** Returns strictly older GPUI experimental assets (including orphaned partials) to delete by ID. */
export function listPrunedGpuiAssets(assets, currentVersion) {
  const current = assertNightlyVersion(currentVersion);
  return assets.filter((asset) => {
    const assetVersion = parseGpuiNightlyAssetVersion(asset?.name);
    return assetVersion !== null && compareReleaseVersions(assetVersion, current) < 0;
  });
}

function defaultRunGh(args, { binary = false } = {}) {
  const command = process.platform === "win32" ? "gh.exe" : "gh";
  const result = spawnSync(command, args, {
    encoding: binary ? null : "utf8",
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    return {
      status: 1,
      stdout: binary ? Buffer.alloc(0) : "",
      stderr: result.error.message,
    };
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? (binary ? Buffer.alloc(0) : ""),
    stderr: binary ? (result.stderr?.toString("utf8") ?? "") : (result.stderr ?? ""),
  };
}

function defaultSleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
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

function ghApiJson(runGh, endpoint, extraArgs = []) {
  const result = runGh(["api", endpoint, ...extraArgs]);
  if (result.status !== 0) {
    throw ghError(result, `gh api ${endpoint}`);
  }
  return JSON.parse(result.stdout);
}

function ghApiPaginated(runGh, baseEndpoint, extractItems = (payload) => payload) {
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

function downloadNightlyState(runGh, repo, tag) {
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

function fetchAndValidateUpstreamRun(runGh, input, expectedRepo, expectedWorkflowPath) {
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
  if (
    !Number.isFinite(runStartedMs) ||
    !Number.isFinite(planStartedMs) ||
    !Number.isFinite(publishCompletedMs)
  ) {
    return { reason: "Upstream attempt timestamps are incomplete." };
  }
  return {
    attemptStartMs: Math.max(runStartedMs, planStartedMs),
    publishCompletedMs,
  };
}

function validateEligibleNightlyEntry(state, headSha, attemptWindow) {
  if (!state || state.nightlies.length === 0) {
    return { reason: "nightly.json is missing or empty." };
  }
  const newest = state.nightlies[0];
  try {
    assertNightlyVersion(newest.version);
  } catch {
    return { reason: `Newest nightly.json version "${newest?.version}" is invalid.` };
  }
  if (!hasStandardNightlyPlatform(newest)) {
    return { reason: `Newest Nightly ${newest.version} published no standard platforms.` };
  }
  if (
    !FULL_SHA_PATTERN.test(String(newest.commit ?? "")) ||
    newest.commit.toLowerCase() !== headSha.toLowerCase()
  ) {
    return {
      reason: `Newest Nightly commit ${newest.commit} does not match upstream head SHA ${headSha}.`,
    };
  }

  const newestCreatedMs = Date.parse(newest.createdAt ?? "");
  if (
    !Number.isFinite(newestCreatedMs) ||
    newestCreatedMs < attemptWindow.startMs ||
    newestCreatedMs > attemptWindow.endMs
  ) {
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

  const runCheck = fetchAndValidateUpstreamRun(runGh, input, expectedRepo, expectedWorkflowPath);
  if (runCheck.reason) {
    return skipEligibility(runCheck.reason);
  }
  const { run, attemptNumber } = runCheck;

  const jobs = ghApiPaginated(
    runGh,
    `repos/${expectedRepo}/actions/runs/${input.runId}/attempts/${attemptNumber}/jobs`,
    (payload) => payload?.jobs ?? [],
  );
  const jobCheck = validateUpstreamAttemptJobs(jobs, run);
  if (jobCheck.reason) {
    return skipEligibility(jobCheck.reason);
  }

  const releaseLookup = fetchPublishedNightlyRelease(runGh, expectedRepo);
  if (releaseLookup.reason) {
    return skipEligibility(releaseLookup.reason);
  }

  const state = downloadNightlyState(runGh, expectedRepo, NIGHTLY_RELEASE_TAG);
  const entryCheck = validateEligibleNightlyEntry(state, run.head_sha, {
    startMs: jobCheck.attemptStartMs - clockSkewMs,
    endMs: jobCheck.publishCompletedMs + clockSkewMs,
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
  } catch {
    throw new Error(`Missing required regular file: ${filePath}`);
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

function parseChecksumsFile(sumsPath, requiredFileName) {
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

  if (!entries.has(requiredFileName)) {
    throw new Error(`Checksum file ${sumsPath} is missing entry for ${requiredFileName}`);
  }
  return entries;
}

async function verifyArtifactChecksums(dir, sumsFileName, requiredAssetName) {
  const entries = parseChecksumsFile(path.join(dir, sumsFileName), requiredAssetName);
  for (const [fileName, expectedHash] of entries) {
    const filePath = path.join(dir, fileName);
    assertRegularFile(filePath);
    const actualHash = await sha256File(filePath);
    if (actualHash !== expectedHash) {
      throw new Error(
        `Checksum mismatch for ${fileName}: expected ${expectedHash}, got ${actualHash}`,
      );
    }
  }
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
  await verifyArtifactChecksums(macosDir, RAW_MACOS_SUMS, RAW_MACOS_DMG);
  await verifyArtifactChecksums(linuxDir, RAW_LINUX_SUMS, RAW_LINUX_TAR);

  rmSync(stagedDir, { recursive: true, force: true });
  mkdirSync(stagedDir, { recursive: true });

  const stagedDmg = path.join(stagedDir, names.dmg);
  const stagedTar = path.join(stagedDir, names.tarGz);
  const stagedSums = path.join(stagedDir, names.checksums);
  copyFileSync(rawMacDmg, stagedDmg);
  copyFileSync(rawLinuxTar, stagedTar);
  await writeChecksums(stagedDir, names.checksums);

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

  const files = { dmg: stagedDmg, tarGz: stagedTar, checksums: stagedSums };
  const hashes = {};
  const sizes = {};
  for (const name of expectedEntries) {
    const filePath = path.join(stagedDir, name);
    sizes[name] = assertRegularFile(filePath);
    hashes[name] = await sha256File(filePath);
  }

  return { stagedDir, names, files, hashes, sizes };
}

function defaultDownloadAssetBytes(runGh, repo, asset) {
  const result = runGh(
    ["api", `repos/${repo}/releases/assets/${asset.id}`, "-H", "Accept: application/octet-stream"],
    { binary: true },
  );
  if (result.status !== 0) {
    throw ghError(result, `Downloading asset ${asset.name} (${asset.id})`);
  }
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout);
}

async function resolveRemoteAssetDigest({ asset, repo, runGh, downloadAssetBytes }) {
  const match = String(asset.digest ?? "").match(REMOTE_DIGEST_PATTERN);
  if (match?.groups?.hash) {
    return { hash: match.groups.hash.toLowerCase(), size: asset.size };
  }
  const bytes = await downloadAssetBytes(asset, { repo, runGh });
  return {
    hash: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
  };
}

async function assertRemoteAssetMatchesLocal({
  asset,
  localHash,
  localSize,
  repo,
  runGh,
  downloadAssetBytes,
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
  const remote = await resolveRemoteAssetDigest({ asset, repo, runGh, downloadAssetBytes });
  if (remote.size !== localSize || remote.hash !== localHash) {
    throw new Error(
      `Remote asset conflict for ${asset.name}: digest ${remote.hash} != local ${localHash}.`,
    );
  }
}

function listReleaseAssets(runGh, repo, releaseId) {
  return ghApiPaginated(runGh, `repos/${repo}/releases/${releaseId}/assets`);
}

function deleteAssetById(runGh, repo, assetId, { ignoreNotFound = false } = {}) {
  const result = runGh(["api", `repos/${repo}/releases/assets/${assetId}`, "-X", "DELETE"]);
  if (result.status !== 0) {
    if (ignoreNotFound && isNotFoundGhError(result)) {
      return false;
    }
    throw ghError(result, `Deleting release asset ${assetId}`);
  }
  return true;
}

async function uploadSingleFileWithoutClobber({
  tag,
  repo,
  releaseId,
  filePath,
  preExistingIds,
  runGh,
  sleep,
  attempts,
  backoffMs,
  warn,
}) {
  const fileName = path.basename(filePath);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = runGh(["release", "upload", tag, filePath, "--repo", repo]);
    if (result.status === 0) {
      return;
    }

    // Remove any partial/starter asset created by a failed upload attempt before retrying.
    try {
      const current = listReleaseAssets(runGh, repo, releaseId);
      for (const asset of current) {
        if (asset.name === fileName && !preExistingIds.has(asset.id)) {
          deleteAssetById(runGh, repo, asset.id, { ignoreNotFound: true });
        }
      }
    } catch {
      // Outer rollback also cleans up newly created assets.
    }

    if (attempt < attempts) {
      const delayMs = attempt * backoffMs;
      warn(
        `Uploading ${fileName} failed (exit ${result.status}); retrying in ${delayMs / 1000}s (${attempt + 1}/${attempts})`,
      );
      await sleep(delayMs);
    } else {
      throw ghError(result, `Failed to upload ${fileName} after ${attempts} attempts`);
    }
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

function rollbackCreatedAssets({ runGh, repo, releaseId, targetNameSet, preExistingIds, warn }) {
  try {
    const currentAssets = listReleaseAssets(runGh, repo, releaseId);
    for (const asset of currentAssets) {
      if (targetNameSet.has(asset?.name) && !preExistingIds.has(asset.id)) {
        deleteAssetById(runGh, repo, asset.id, { ignoreNotFound: true });
      }
    }
  } catch (rollbackError) {
    warn(
      `::warning::Failed while rolling back newly created GPUI assets: ${rollbackError.message}`,
    );
  }
}

async function uploadAndVerifyTargets({
  tag,
  repo,
  releaseId,
  stagedDir,
  orderedUploadNames,
  missingNames,
  preExistingIds,
  staged,
  deps,
}) {
  const { runGh, downloadAssetBytes, sleep, warn, uploadAttempts, uploadBackoffMs } = deps;
  const targetNameSet = new Set(orderedUploadNames);
  const uploaded = [];

  try {
    for (const name of missingNames) {
      await uploadSingleFileWithoutClobber({
        tag,
        repo,
        releaseId,
        filePath: path.join(stagedDir, name),
        preExistingIds,
        runGh,
        sleep,
        attempts: uploadAttempts,
        backoffMs: uploadBackoffMs,
        warn,
      });
      uploaded.push(name);
    }

    const postUploadAssets = listReleaseAssets(runGh, repo, releaseId);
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
        downloadAssetBytes,
      });
    }
    return uploaded;
  } catch (error) {
    rollbackCreatedAssets({ runGh, repo, releaseId, targetNameSet, preExistingIds, warn });
    throw error;
  }
}

function findStaleUploadReason(state, existingAssets, normalizedVersion, normalizedCommit) {
  const newest = state?.nightlies?.[0];
  if (
    !newest ||
    newest.version !== normalizedVersion ||
    String(newest.commit ?? "").toLowerCase() !== normalizedCommit ||
    !hasStandardNightlyPlatform(newest)
  ) {
    return `Skipping GPUI upload for ${normalizedVersion}: nightly.json newest entry is ${newest?.version ?? "missing"} (${newest?.commit ?? "none"}).`;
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
    downloadAssetBytes: (asset, ctx) => defaultDownloadAssetBytes(ctx.runGh, ctx.repo, asset),
    sleep: defaultSleep,
    log: console.log,
    warn: console.warn,
    uploadAttempts: 5,
    uploadBackoffMs: 15_000,
    ...deps,
  };
  const { runGh, downloadAssetBytes, log, warn } = resolvedDeps;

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

  const staged = await stageGpuiNightlyAssets({
    macosDir,
    linuxDir,
    stagedDir,
    version: normalizedVersion,
  });
  const orderedUploadNames = [staged.names.dmg, staged.names.tarGz, staged.names.checksums];

  const release = ghApiJson(runGh, `repos/${repo}/releases/tags/${tag}`);
  if (release?.draft !== false || release?.prerelease !== true) {
    throw new Error(`Target release ${tag} is not a published prerelease.`);
  }
  const state = downloadNightlyState(runGh, repo, tag);
  const existingAssets = listReleaseAssets(runGh, repo, release.id);
  const staleReason = findStaleUploadReason(
    state,
    existingAssets,
    normalizedVersion,
    normalizedCommit,
  );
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
      downloadAssetBytes,
    });
  }

  const missingNames = orderedUploadNames.filter((name) => !existingTargets.has(name));
  const uploaded =
    missingNames.length === 0
      ? []
      : await uploadAndVerifyTargets({
          tag,
          repo,
          releaseId: release.id,
          stagedDir,
          orderedUploadNames,
          missingNames,
          preExistingIds,
          staged,
          deps: resolvedDeps,
        });

  const verifiedAssets = listReleaseAssets(runGh, repo, release.id);
  const pruned = [];
  for (const asset of listPrunedGpuiAssets(verifiedAssets, normalizedVersion)) {
    if (deleteAssetById(runGh, repo, asset.id, { ignoreNotFound: true })) {
      pruned.push({ id: asset.id, name: asset.name });
    }
  }

  log(
    missingNames.length === 0
      ? `Verified identical GPUI Nightly assets for ${normalizedVersion}; pruned ${pruned.length} older asset(s).`
      : `Published ${uploaded.length} GPUI Nightly asset(s) for ${normalizedVersion}; pruned ${pruned.length} older asset(s).`,
  );

  return {
    status: missingNames.length === 0 ? "already_present" : "uploaded",
    releaseId: release.id,
    version: normalizedVersion,
    uploaded,
    pruned,
  };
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
        macosDir: requireOption(options, "macos-dir"),
        linuxDir: requireOption(options, "linux-dir"),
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
