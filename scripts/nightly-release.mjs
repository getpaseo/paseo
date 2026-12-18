// The Nightly release record and the decisions the Nightly workflow makes from
// it. Each Nightly publishes to its own `v<version>` GitHub prerelease carrying
// Electron desktop, GPUI NATIVE-EXPERIMENTAL, Android APK, and `nightly.json`.
// The workflow only moves files; this module decides versions, notes, retry
// targets, and release pruning.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import { getReleaseLookupTag } from "./github-release.mjs";
import { isMainModule } from "./is-main-module.mjs";
import {
  compareReleaseVersions,
  computeNightlyVersion,
  isNightlyReleaseTag,
  nightlyReleaseTag,
  parseReleaseVersion,
} from "./release-version-utils.mjs";

export { isNightlyReleaseTag, nightlyReleaseTag };
export const NIGHTLY_STATE_ASSET = "nightly.json";
export const NIGHTLY_KEPT_RELEASES = 5;
export const RELEASES_JQ_FILTER =
  "[.[] | {id, tag_name, draft, prerelease, html_url, assets: [.assets[] | {name, state}]}]";
export const REQUIRED_DESKTOP_PLATFORMS = ["macos", "windows", "linux"];
export const CORE_NIGHTLY_PLATFORMS = ["macos", "windows", "linux", "npm"];
export const MOBILE_NIGHTLY_PLATFORMS = ["android", "ios"];
export const GPUI_NIGHTLY_PLATFORMS = ["gpui-macos", "gpui-linux"];
export const NIGHTLY_PLATFORMS = [
  ...CORE_NIGHTLY_PLATFORMS,
  ...MOBILE_NIGHTLY_PLATFORMS,
  ...GPUI_NIGHTLY_PLATFORMS,
];
export const GPUI_EXPERIMENTAL_PREFIX = "Paseo-GPUI-NATIVE-EXPERIMENTAL";
export const DESKTOP_PLATFORM_ARTIFACTS = {
  macos: ["desktop-macos-arm64", "desktop-macos-x64"],
  windows: ["desktop-windows"],
  linux: ["desktop-linux"],
};
export const ANDROID_PLATFORM_ARTIFACTS = {
  android: ["android-nightly-apk"],
};
export const TESTFLIGHT_CHANGELOG_MAX_LENGTH = 4000;

const STATE_SCHEMA_VERSION = 1;
const PULL_REQUEST_SUBJECT = /^(?<title>.+?) \(#(?<number>\d+)\)$/;
const RELEASE_CHORE_SUBJECT = /^chore\(release\)/;

/** Exact GPUI NATIVE-EXPERIMENTAL release asset filenames for a Nightly version. */
export function gpuiNightlyAssetNames(version) {
  const parsed = parseReleaseVersion(String(version ?? "").trim());
  if (!parsed.isNightly) {
    throw new Error(`${version} is not a Nightly version.`);
  }
  return {
    macos: `${GPUI_EXPERIMENTAL_PREFIX}-macOS-arm64-${parsed.version}.dmg`,
    linux: `${GPUI_EXPERIMENTAL_PREFIX}-Linux-x64-${parsed.version}.tar.gz`,
    checksums: `${GPUI_EXPERIMENTAL_PREFIX}-SHA256SUMS-${parsed.version}.txt`,
  };
}

export function emptyNightlyState() {
  return { schemaVersion: STATE_SCHEMA_VERSION, nightlies: [] };
}

export function parseNightlyState(text) {
  if (!text.trim()) {
    return emptyNightlyState();
  }
  const state = JSON.parse(text);
  if (state.schemaVersion !== STATE_SCHEMA_VERSION || !Array.isArray(state.nightlies)) {
    throw new Error(`Unsupported ${NIGHTLY_STATE_ASSET} schema.`);
  }
  return state;
}

export function serializeNightlyState(state) {
  return `${JSON.stringify(state, null, 2)}\n`;
}

function findNightly(state, version) {
  const entry = state.nightlies.find((nightly) => nightly.version === version);
  if (!entry) {
    throw new Error(`Nightly ${version} is not in ${NIGHTLY_STATE_ASSET}.`);
  }
  return entry;
}

function assertPlatform(platform) {
  if (!NIGHTLY_PLATFORMS.includes(platform)) {
    throw new Error(`Unknown Nightly platform "${platform}".`);
  }
}

// ---------------------------------------------------------------------------
// Pull requests in a commit range
// ---------------------------------------------------------------------------

export function createGit(cwd) {
  return (args) => execFileSync("git", args, { cwd, encoding: "utf8" });
}

/**
 * Resolves origin's current `main` head and fetches it locally. Scheduled runs
 * check out the commit GitHub queued them at, which can lag behind `main`.
 */
export function resolveMainHead(git) {
  const output = git(["ls-remote", "origin", "refs/heads/main"]).trim();
  const sha = output.split(/\s+/)[0];
  if (!sha) {
    throw new Error("Could not resolve origin refs/heads/main.");
  }
  git(["fetch", "--quiet", "origin", sha]);
  return sha;
}

/**
 * Pull requests merged in `range`, newest first, read from squash-merge
 * subjects ("Title (#123)"). Release chores are not product changes.
 */
export function listPullRequests(git, range) {
  const output = git(["log", "--format=%s", range]);
  const pullRequests = [];
  const seen = new Set();
  for (const subject of output.split("\n")) {
    const match = subject.trim().match(PULL_REQUEST_SUBJECT);
    if (!match?.groups || RELEASE_CHORE_SUBJECT.test(subject)) {
      continue;
    }
    const number = Number.parseInt(match.groups.number, 10);
    if (seen.has(number)) {
      continue;
    }
    seen.add(number);
    pullRequests.push({ number, title: match.groups.title });
  }
  return pullRequests;
}

/**
 * Pull requests in `source` that Stable does not have yet. Stable is cut on a
 * release branch, so a fix it shipped by cherry-pick has a different commit
 * than the one on main. The pull request number identifies it on both sides.
 */
export function listChangesSinceStable(git, { source, stableTag }) {
  const shippedInStable = new Set(
    listPullRequests(git, `${source}..${stableTag}`).map((pullRequest) => pullRequest.number),
  );
  return listPullRequests(git, `${stableTag}..${source}`).filter(
    (pullRequest) => !shippedInStable.has(pullRequest.number),
  );
}

// ---------------------------------------------------------------------------
// Planning a Nightly
// ---------------------------------------------------------------------------

/**
 * Whether this Nightly's GitHub prerelease was promoted out of draft. A planned
 * Nightly that remained a draft because a required Electron desktop build failed
 * never reached desktop testers.
 */
export function isPublished(nightly) {
  if (nightly.publishedAt !== undefined) {
    return Boolean(nightly.publishedAt);
  }
  return REQUIRED_DESKTOP_PLATFORMS.every((platform) => Boolean(nightly.platforms?.[platform]));
}

export function newestPublished(state) {
  return state.nightlies.find(isPublished) ?? null;
}

/**
 * When testers could first get a pull request: the earliest time any platform
 * offered a Nightly that contains it. Null until a platform has offered one.
 */
function firstAvailability(state, number) {
  let first = null;
  for (const nightly of state.nightlies) {
    if (!nightly.notes.sinceStable.some((pullRequest) => pullRequest.number === number)) {
      continue;
    }
    for (const { availableAt } of Object.values(nightly.platforms)) {
      if (first === null || availableAt < first.availableAt) {
        first = { version: nightly.version, availableAt };
      }
    }
  }
  return first;
}

function collectKnownNightlyVersions(state, existingTags) {
  const versions = new Set(state.nightlies.map((nightly) => nightly.version));
  for (const rawTag of existingTags) {
    if (isNightlyReleaseTag(rawTag)) {
      versions.add(rawTag.trim().slice(1));
    }
  }
  return [...versions];
}

/**
 * What tonight's run does. It skips when the newest published Nightly already
 * has main's commit. Otherwise it names the next version and records the new
 * entry (as an unpublished draft) before anything builds, so a failed platform
 * can be retried from the same commit after main moves on.
 */
export function planNightly({ state, git, source, stable, now, existingTags = [] }) {
  const previous = newestPublished(state);
  if (previous?.commit === source) {
    return {
      action: "skip",
      reason: `main is still at ${source.slice(0, 12)}, published as ${previous.version}.`,
      targetVersion: previous.version,
      state,
    };
  }

  const version = computeNightlyVersion({
    stableVersion: stable.version,
    date: now,
    publishedVersions: collectKnownNightlyVersions(state, existingTags),
  });
  const sinceStable = listChangesSinceStable(git, { source, stableTag: stable.tag });
  const sinceNightly = previous
    ? listPullRequests(git, `${previous.commit}..${source}`).map(
        (pullRequest) => pullRequest.number,
      )
    : null;

  const entry = {
    version,
    commit: source,
    createdAt: now.toISOString(),
    publishedAt: null,
    stable: { version: stable.version, tag: stable.tag },
    previous: previous ? { version: previous.version, commit: previous.commit } : null,
    notes: {
      sinceNightly:
        sinceNightly === null
          ? null
          : sinceStable.filter((pullRequest) => sinceNightly.includes(pullRequest.number)),
      sinceStable,
    },
    platforms: {},
  };

  return {
    action: "build",
    version,
    commit: source,
    platforms: [...NIGHTLY_PLATFORMS],
    state: { ...state, nightlies: [entry, ...state.nightlies] },
  };
}

/**
 * Rebuilds a recorded Nightly from its recorded commit, for the platforms that
 * are neither published nor already staged on its draft release. Pending
 * platforms (e.g. TestFlight builds awaiting Apple review) count as zero
 * exposure and remain eligible on retry.
 */
export function retryNightly(state, version, { existingReleaseTags } = {}) {
  const entry = findNightly(state, version);
  const tag = nightlyReleaseTag(entry.version);
  let staged = new Set(entry.stagedPlatforms ?? []);
  if (existingReleaseTags && !existingReleaseTags.has(tag)) {
    if (isPublished(entry)) {
      throw new Error(
        `Cannot retry ${version}: its GitHub release ${tag} has already been pruned.`,
      );
    }
    const head = newestPublished(state);
    if (head && compareReleaseVersions(entry.version, head.version) < 0) {
      throw new Error(
        `Cannot retry ${version}: newer Nightly ${nightlyReleaseTag(head.version)} is already published.`,
      );
    }
    staged = new Set();
  }
  const platforms = NIGHTLY_PLATFORMS.filter(
    (platform) => !entry.platforms[platform] && !staged.has(platform),
  );
  if (platforms.length === 0 && isPublished(entry)) {
    return { action: "skip", reason: `${version} is already available on every platform.` };
  }
  return { action: "build", version: entry.version, commit: entry.commit, platforms };
}

/**
 * Finds the newest workflow run matching `expectedTitle` that still has
 * non-expired artifacts for every name in `requiredArtifacts`. Walks runs
 * newest-to-oldest so an early failed retry with zero artifacts does not mask
 * an earlier run whose artifacts are still valid.
 */
export function findReusableRun({ expectedTitle, requiredArtifacts, listRuns, listRunArtifacts }) {
  if (requiredArtifacts.length === 0) {
    return null;
  }
  const matchingRuns = listRuns()
    .filter((run) => run.displayTitle === expectedTitle)
    .sort((left, right) => right.databaseId - left.databaseId);

  for (const run of matchingRuns) {
    const available = new Set(
      listRunArtifacts(run.databaseId)
        .filter((artifact) => !artifact.expired)
        .map((artifact) => artifact.name),
    );
    if (requiredArtifacts.every((artifact) => available.has(artifact))) {
      return run.databaseId;
    }
  }
  return null;
}

/**
 * Finds the newest `desktop-release.yml` run for `version` that still has
 * non-expired artifacts for every missing desktop platform.
 */
export function findReusableDesktopRun({ version, platforms, listRuns, listRunArtifacts }) {
  const requiredArtifacts = platforms
    .filter((platform) => platform in DESKTOP_PLATFORM_ARTIFACTS)
    .flatMap((platform) => DESKTOP_PLATFORM_ARTIFACTS[platform]);
  return findReusableRun({
    expectedTitle: `Desktop Nightly ${version}`,
    requiredArtifacts,
    listRuns,
    listRunArtifacts,
  });
}

/**
 * Finds the newest `android-apk-release.yml` run for `version` that still has
 * a non-expired `android-nightly-apk` artifact.
 */
export function findReusableAndroidRun({
  version,
  platforms = ["android"],
  listRuns,
  listRunArtifacts,
}) {
  const requiredArtifacts = platforms
    .filter((platform) => platform in ANDROID_PLATFORM_ARTIFACTS)
    .flatMap((platform) => ANDROID_PLATFORM_ARTIFACTS[platform]);
  return findReusableRun({
    expectedTitle: `Android Nightly ${version}`,
    requiredArtifacts,
    listRuns,
    listRunArtifacts,
  });
}

// ---------------------------------------------------------------------------
// Platform availability
// ---------------------------------------------------------------------------

/** The newest Nightly that is available on `platform`, or null. */
export function platformHead(state, platform) {
  assertPlatform(platform);
  return state.nightlies.find((nightly) => nightly.platforms[platform]) ?? null;
}

function omitPendingPlatform(nightly, platform) {
  if (!nightly.pendingPlatforms || !(platform in nightly.pendingPlatforms)) {
    return nightly;
  }
  const { [platform]: _removed, ...remaining } = nightly.pendingPlatforms;
  if (Object.keys(remaining).length === 0) {
    const { pendingPlatforms: _dropped, ...withoutPending } = nightly;
    return withoutPending;
  }
  return { ...nightly, pendingPlatforms: remaining };
}

/**
 * Records that `version` became available on `platform` and says whether it is
 * the newest build on that platform. Clears any matching `pendingPlatforms` entry.
 */
export function recordAvailability(state, { version, platform, at, metadata = null }) {
  assertPlatform(platform);
  const entry = findNightly(state, version);
  const head = platformHead(state, platform);
  const becomesHead = head === null || compareReleaseVersions(version, head.version) >= 0;
  const record = { availableAt: at.toISOString(), ...metadata };
  const nightlies = state.nightlies.map((nightly) => {
    if (nightly !== entry) {
      return nightly;
    }
    const cleaned = omitPendingPlatform(nightly, platform);
    return {
      ...cleaned,
      platforms: {
        ...cleaned.platforms,
        [platform]: cleaned.platforms[platform] ?? record,
      },
    };
  });
  return { state: { ...state, nightlies }, becomesHead };
}

/**
 * Records that `platform` uploaded its assets to the unpublished draft release
 * for `version`. Draft assets do not count as user exposure until promoted, but
 * recording them lets `retry_version` skip rebuilding them.
 */
export function recordStagedPlatform(state, { version, platform }) {
  assertPlatform(platform);
  const entry = findNightly(state, version);
  if (entry.platforms[platform]) {
    return { state };
  }
  const existing = new Set(entry.stagedPlatforms ?? []);
  existing.add(platform);
  const nightlies = state.nightlies.map((nightly) => {
    if (nightly !== entry) {
      return nightly;
    }
    return { ...nightly, stagedPlatforms: [...existing] };
  });
  return { state: { ...state, nightlies } };
}

/**
 * Marks `version`'s GitHub prerelease as published and promotes every included
 * GitHub-hosted platform (`platforms`) into live availability.
 */
export function markReleasePublished(state, { version, at, platforms }) {
  const entry = findNightly(state, version);
  const iso = at.toISOString();
  for (const platform of platforms) {
    assertPlatform(platform);
  }
  const nightlies = state.nightlies.map((nightly) => {
    if (nightly !== entry) {
      return nightly;
    }
    const { stagedPlatforms: _dropped, ...rest } = nightly;
    const nextPlatforms = { ...rest.platforms };
    for (const platform of platforms) {
      nextPlatforms[platform] ??= { availableAt: iso };
    }
    return {
      ...rest,
      publishedAt: rest.publishedAt ?? iso,
      platforms: nextPlatforms,
    };
  });
  return { state: { ...state, nightlies } };
}

/**
 * Records a submitted-but-not-yet-available platform (e.g. TestFlight build
 * awaiting Beta App Review). Pending entries count as zero exposure everywhere
 * (`isPublished`, `firstAvailability`, `platformHead`, `retryNightly`, website).
 */
export function recordPendingPlatform(state, { version, platform, details }) {
  assertPlatform(platform);
  const entry = findNightly(state, version);
  if (entry.platforms[platform]) {
    return { state };
  }
  const nightlies = state.nightlies.map((nightly) =>
    nightly === entry
      ? {
          ...nightly,
          pendingPlatforms: {
            ...nightly.pendingPlatforms,
            [platform]: details,
          },
        }
      : nightly,
  );
  return { state: { ...state, nightlies } };
}

/** Whether any recorded Nightly has a pending iOS TestFlight build awaiting approval backfill. */
export function hasPendingIosBuilds(state) {
  return state.nightlies.some((nightly) =>
    Boolean(nightly.pendingPlatforms?.ios && !nightly.platforms.ios),
  );
}

/**
 * Reconciles recorded `pendingPlatforms.ios` entries against App Store Connect:
 * promotes build numbers in `approvedBuilds` into `platforms.ios` and clears
 * rejected/expired build numbers in `terminalBuilds` so stale pending entries
 * do not trigger endless quiet-day checks.
 */
export function backfillApprovedIosBuilds(state, { approvedBuilds, terminalBuilds = [], at }) {
  const approvedSet = new Set(
    (approvedBuilds ?? []).map((value) => String(value).trim()).filter(Boolean),
  );
  const terminalSet = new Set(
    (terminalBuilds ?? []).map((value) => String(value).trim()).filter(Boolean),
  );
  if (approvedSet.size === 0 && terminalSet.size === 0) {
    return { state, backfilledVersions: [], clearedVersions: [] };
  }

  let current = state;
  const backfilledVersions = [];
  const clearedVersions = [];
  for (const nightly of state.nightlies) {
    const pending = nightly.pendingPlatforms?.ios;
    if (!pending || nightly.platforms.ios) {
      continue;
    }
    const buildNumber = String(pending.buildNumber);
    if (approvedSet.has(buildNumber)) {
      current = recordAvailability(current, {
        version: nightly.version,
        platform: "ios",
        at,
        metadata: {
          appVersion: pending.appVersion,
          buildNumber,
        },
      }).state;
      backfilledVersions.push(nightly.version);
    } else if (terminalSet.has(buildNumber)) {
      current = {
        ...current,
        nightlies: current.nightlies.map((candidate) =>
          candidate.version === nightly.version ? omitPendingPlatform(candidate, "ios") : candidate,
        ),
      };
      clearedVersions.push(nightly.version);
    }
  }
  return { state: current, backfilledVersions, clearedVersions };
}

function parseJsonOrNull(text) {
  if (typeof text !== "string" || !text.trim()) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function collectUniqueBuildNumbers(results, field) {
  const values = new Set();
  for (const source of results) {
    for (const build of source?.[field] ?? []) {
      const text = String(build).trim();
      if (text) {
        values.add(text);
      }
    }
  }
  return [...values];
}

function toBuildStatusResult(result, approvedBuilds, terminalBuilds) {
  if (!result?.build_number) {
    return null;
  }
  if (result.status !== "available" && result.status !== "pending_review") {
    return null;
  }
  return {
    status: result.status,
    appVersion: result.app_version || "0.999.0",
    buildNumber: String(result.build_number),
    approvedBuilds,
    ...(terminalBuilds.length > 0 ? { terminalBuilds } : {}),
  };
}

function isSkippedPendingReviewCheck(checkResult) {
  if (!checkResult) {
    return false;
  }
  if (checkResult.status === "skipped_pending_review") {
    return true;
  }
  return (
    checkResult.should_build === false &&
    checkResult.should_distribute_existing !== true &&
    checkResult.status !== "ready_to_distribute"
  );
}

function isReadyCheck(checkResult) {
  return checkResult?.status === "ready" || checkResult?.status === "ready_to_distribute";
}

/**
 * Extracts structured iOS Nightly workflow status and approved/terminal build
 * backfill lists from `eas workflow:run nightly-ios.yml --non-interactive --wait --json`.
 */
export function parseEasIosWorkflowResult(rawOutput) {
  const parsed = parseJsonOrNull(String(rawOutput ?? ""));
  if (!parsed) {
    return { status: "failed", approvedBuilds: [] };
  }

  const jobs = Array.isArray(parsed.jobs) ? parsed.jobs : [];
  const jobResult = (key) =>
    parseJsonOrNull(jobs.find((job) => job?.key === key)?.outputs?.result_json);
  const checkResult = jobResult("check_review");
  const verifyResult = jobResult("verify_beta_state");
  const approvedBuilds = collectUniqueBuildNumbers([checkResult, verifyResult], "approved_builds");
  const terminalBuilds = collectUniqueBuildNumbers([checkResult, verifyResult], "terminal_builds");
  const extra = terminalBuilds.length > 0 ? { terminalBuilds } : {};

  const direct =
    toBuildStatusResult(verifyResult, approvedBuilds, terminalBuilds) ??
    toBuildStatusResult(checkResult, approvedBuilds, terminalBuilds);
  if (direct) {
    return direct;
  }

  if (isSkippedPendingReviewCheck(checkResult)) {
    return {
      status: "skipped_pending_review",
      appVersion: checkResult.app_version || "0.999.0",
      approvedBuilds,
      ...extra,
    };
  }

  const anyJobFailed = jobs.some((job) => job?.status === "FAILURE" || job?.status === "CANCELED");
  if (isReadyCheck(checkResult) && !anyJobFailed) {
    return {
      status: "checked",
      appVersion: checkResult.app_version || "0.999.0",
      approvedBuilds,
      ...extra,
    };
  }

  return { status: "failed", approvedBuilds, ...extra };
}

// ---------------------------------------------------------------------------
// Release body & TestFlight changelog
// ---------------------------------------------------------------------------

const PLATFORM_LABELS = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
  npm: "npm",
  android: "Android",
  ios: "iOS",
  "gpui-macos": "GPUI macOS (NATIVE-EXPERIMENTAL)",
  "gpui-linux": "GPUI Linux (NATIVE-EXPERIMENTAL)",
};

/**
 * Deterministic plain-text TestFlight "What to Test" changelog for a planned
 * Nightly, capped to `maxLength` (Apple's 4,000-character limit) and starting
 * with `Nightly <version> (<short-sha>)`.
 */
export function renderTestFlightChangelog(
  state,
  { version, maxLength = TESTFLIGHT_CHANGELOG_MAX_LENGTH },
) {
  const entry = findNightly(state, version);
  const shortSha = entry.commit.slice(0, 7);
  const formatPlainPullRequests = (pullRequests) =>
    pullRequests.length === 0
      ? "No pull requests."
      : pullRequests.map((pr) => `- ${pr.title} (#${pr.number})`).join("\n");

  const lines = [`Nightly ${entry.version} (${shortSha})`];
  if (entry.notes.sinceNightly !== null && entry.previous) {
    lines.push(
      "",
      `Since last Nightly (${entry.previous.version}):`,
      formatPlainPullRequests(entry.notes.sinceNightly),
    );
  }
  lines.push(
    "",
    `Since Stable (${entry.stable.version}):`,
    formatPlainPullRequests(entry.notes.sinceStable),
  );

  const text = lines.join("\n");
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function formatDay(isoDate) {
  return new Date(isoDate).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function formatPullRequest(state, pullRequest, repository) {
  const link = `[#${pullRequest.number}](https://github.com/${repository}/pull/${pullRequest.number})`;
  const first = firstAvailability(state, pullRequest.number);
  const exposure = first ? ` · first in Nightly ${formatDay(first.availableAt)}` : "";
  return `- ${pullRequest.title} (${link})${exposure}`;
}

function formatPullRequestList(state, pullRequests, repository) {
  if (pullRequests.length === 0) {
    return "No pull requests.";
  }
  return pullRequests
    .map((pullRequest) => formatPullRequest(state, pullRequest, repository))
    .join("\n");
}

function renderGpuiSection(entry) {
  const names = gpuiNightlyAssetNames(entry.version);
  const hasMacos = Boolean(entry.platforms["gpui-macos"]);
  const hasLinux = Boolean(entry.platforms["gpui-linux"]);
  const lines = [
    "### ⚠️ GPUI Native — NATIVE-EXPERIMENTAL",
    "**For testers only.** Features may be missing or broken. Bring a running Paseo daemon. Use Direct connection or paste a pairing link. QR scanning is unavailable. Download updates manually.",
    "",
  ];

  if (!hasMacos && !hasLinux) {
    lines.push("GPUI Native (`NATIVE-EXPERIMENTAL`) builds were not included in this Nightly.");
    return lines;
  }

  lines.push(
    `In Assets, look for **\`${GPUI_EXPERIMENTAL_PREFIX}\`** (checksums in \`${names.checksums}\`):`,
  );
  if (hasMacos) {
    lines.push(
      `* Apple silicon, macOS 15+ (\`${names.macos}\`) · open the DMG and copy Paseo GPUI.app to Applications`,
    );
  }
  if (hasLinux) {
    lines.push(
      `* Linux x64, Ubuntu 24.04 test target (\`${names.linux}\`) · extract the tar.gz and run \`./paseo-gpui-linux-x64/paseo-gpui\` · requires a graphical desktop and Vulkan`,
    );
  }
  return lines;
}

/**
 * The per-Nightly GitHub prerelease body. Pass `version` to render notes for a
 * specific Nightly (including a preview during `plan`); omit to render the
 * newest published Nightly.
 */
export function renderNightlyNotes(state, { repository, version }) {
  const entry = version ? findNightly(state, version) : newestPublished(state);
  if (!entry) {
    return "No Nightly has been published yet.";
  }
  const source = `https://github.com/${repository}`;
  const tag = nightlyReleaseTag(entry.version);

  const lines = [
    `A new Nightly is built from main on days it changes. Things may break. Choose Stable if you rely on Paseo for everyday work.`,
    "",
    `**${tag}** from [\`${entry.commit.slice(0, 12)}\`](${source}/commit/${entry.commit}), built ${entry.createdAt}.`,
    "",
    "| Platform | Status | Available since |",
    "| --- | --- | --- |",
  ];

  const isVisibleMobilePlatform = (platform) => {
    const hasEntryStatus = Boolean(entry.platforms[platform] || entry.pendingPlatforms?.[platform]);
    return hasEntryStatus || platformHead(state, platform) !== null;
  };
  const visiblePlatforms = [
    ...CORE_NIGHTLY_PLATFORMS,
    ...MOBILE_NIGHTLY_PLATFORMS.filter(isVisibleMobilePlatform),
    ...GPUI_NIGHTLY_PLATFORMS.filter((platform) => Boolean(entry.platforms[platform])),
  ];

  for (const platform of visiblePlatforms) {
    const info = entry.platforms[platform];
    if (info) {
      lines.push(`| ${PLATFORM_LABELS[platform]} | ${entry.version} | ${info.availableAt} |`);
    } else if (entry.pendingPlatforms?.[platform]) {
      lines.push(`| ${PLATFORM_LABELS[platform]} | Pending review | |`);
    } else {
      lines.push(`| ${PLATFORM_LABELS[platform]} | Not included | |`);
    }
  }

  lines.push(
    "",
    "### Regular desktop downloads",
    "[Download Electron Nightly](https://paseo.sh/download?channel=nightly) for the usual desktop experience.",
    "",
    "---",
    "",
    ...renderGpuiSection(entry),
    "",
    "---",
  );

  if (entry.notes.sinceNightly !== null && entry.previous) {
    lines.push(
      "",
      `### Since last Nightly ${nightlyReleaseTag(entry.previous.version)}`,
      "",
      formatPullRequestList(state, entry.notes.sinceNightly, repository),
    );
  }
  lines.push(
    "",
    `### Since Stable ${entry.stable.version}`,
    "",
    formatPullRequestList(state, entry.notes.sinceStable, repository),
  );
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Release discovery & pruning (keeps GitHub releases.atom uncrowded)
// ---------------------------------------------------------------------------

/**
 * Picks the newest Nightly release (published or draft, by semver descending)
 * that holds `nightly.json`, and collects all existing Nightly release tags so
 * same-day build numbers never collide even after a crashed draft.
 */
export function selectLatestStateRelease(releases) {
  const nightlyReleases = releases
    .filter((release) => isNightlyReleaseTag(release?.tag_name))
    .sort((left, right) => compareReleaseVersions(right.tag_name.slice(1), left.tag_name.slice(1)));

  const existingTags = nightlyReleases.map((release) => release.tag_name);
  const draftTags = nightlyReleases
    .filter((release) => release.draft === true)
    .map((release) => release.tag_name);
  const hasCompleteStateAsset = (release) =>
    (release.assets ?? []).some(
      (asset) => asset?.name === NIGHTLY_STATE_ASSET && asset?.state !== "starter",
    );
  const stateRelease = nightlyReleases.find(hasCompleteStateAsset) ?? null;
  const newestPublishedRelease = nightlyReleases.find(
    (release) => release.draft !== true && release.prerelease === true,
  );
  const fellBackPastPublished =
    newestPublishedRelease &&
    (!stateRelease ||
      compareReleaseVersions(
        stateRelease.tag_name.slice(1),
        newestPublishedRelease.tag_name.slice(1),
      ) < 0);
  if (fellBackPastPublished) {
    throw new Error(
      `Published Nightly ${newestPublishedRelease.tag_name} is missing a completed ${NIGHTLY_STATE_ASSET}; refusing to fall back to an older snapshot.`,
    );
  }

  return { stateRelease, existingTags, draftTags };
}

/**
 * Lists older Nightly releases to prune so GitHub's 10-entry `releases.atom`
 * feed always keeps non-Nightly slots for Stable and legacy Beta updaters.
 *
 * - Keeps the newest `keep` published Nightly prereleases (by semver descending).
 * - Deletes abandoned Nightly drafts strictly older than `newestPublishedVersion`.
 * - Never touches Stable, Beta, or non-Nightly releases.
 */
export function listPrunedNightlyReleases(
  releases,
  { keep = NIGHTLY_KEPT_RELEASES, newestPublishedVersion = null } = {},
) {
  const nightlyReleases = releases.filter((release) => isNightlyReleaseTag(release?.tag_name));

  const published = nightlyReleases
    .filter((release) => !release.draft && release.prerelease)
    .sort((left, right) => compareReleaseVersions(right.tag_name.slice(1), left.tag_name.slice(1)));
  const publishedToDelete = published.slice(keep);

  let draftsToDelete = [];
  if (newestPublishedVersion) {
    const isOlderDraft = (release) =>
      release.draft === true &&
      compareReleaseVersions(release.tag_name.slice(1), newestPublishedVersion) < 0;
    draftsToDelete = nightlyReleases.filter(isOlderDraft);
  }

  return { publishedToDelete, draftsToDelete };
}

// ---------------------------------------------------------------------------
// Command line, used by .github/workflows/nightly.yml
// ---------------------------------------------------------------------------

export function parseOptions(argv) {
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

export function requireOption(options, name) {
  const value = options[name];
  if (!value) {
    throw new Error(`Missing --${name}.`);
  }
  return value;
}

function readState(path) {
  return parseNightlyState(readFileSync(path, "utf8"));
}

function writeOutputs(outputs) {
  for (const [key, value] of Object.entries(outputs)) {
    process.stdout.write(`${key}=${value}\n`);
  }
}

function createGhRunLookup(repository, workflow) {
  return {
    listRuns: () =>
      JSON.parse(
        execFileSync(
          "gh",
          [
            "run",
            "list",
            "--repo",
            repository,
            "--workflow",
            workflow,
            "--event",
            "workflow_dispatch",
            "--limit",
            "100",
            "--json",
            "databaseId,displayTitle",
          ],
          { encoding: "utf8" },
        ),
      ),
    listRunArtifacts: (id) =>
      JSON.parse(
        execFileSync("gh", ["api", `repos/${repository}/actions/runs/${id}/artifacts`], {
          encoding: "utf8",
        }),
      ).artifacts ?? [],
  };
}

export function findReleaseByTag(releases, tag) {
  const exactPublished = releases.find((release) => !release.draft && release.tag_name === tag);
  if (exactPublished) {
    return exactPublished;
  }
  return releases.find((release) => release.draft === true && release.tag_name === tag) ?? null;
}

const GITHUB_HOSTED_PLATFORMS = new Set([
  ...REQUIRED_DESKTOP_PLATFORMS,
  "android",
  ...GPUI_NIGHTLY_PLATFORMS,
]);

/**
 * Reconciles `nightly.json` against live GitHub release draft status so a
 * failed draft promotion can never leave an unpublished draft marked published
 * or expose draft GitHub-hosted assets as tester-available (preserving
 * independent npm and iOS availability).
 * Accepts either release objects (`{ draft, tag_name }`) or draft tag strings.
 */
export function reconcileDraftReleases(state, releasesOrDraftTags) {
  const draftVersions = new Set();
  for (const item of releasesOrDraftTags ?? []) {
    if (typeof item === "string") {
      if (isNightlyReleaseTag(item)) {
        draftVersions.add(item.trim().slice(1));
      }
      continue;
    }
    if (item?.draft === true && isNightlyReleaseTag(item?.tag_name)) {
      draftVersions.add(item.tag_name.trim().slice(1));
    }
  }
  if (draftVersions.size === 0) {
    return state;
  }
  let changed = false;
  const nightlies = state.nightlies.map((nightly) => {
    if (!draftVersions.has(nightly.version)) {
      return nightly;
    }
    const hostedAvailable = Object.keys(nightly.platforms ?? {}).filter((platform) =>
      GITHUB_HOSTED_PLATFORMS.has(platform),
    );
    if (!nightly.publishedAt && hostedAvailable.length === 0) {
      return nightly;
    }
    changed = true;
    const platforms = { ...nightly.platforms };
    const staged = new Set(nightly.stagedPlatforms ?? []);
    for (const platform of hostedAvailable) {
      delete platforms[platform];
      staged.add(platform);
    }
    const next = { ...nightly, publishedAt: null, platforms };
    if (staged.size > 0) {
      next.stagedPlatforms = [...staged];
    }
    return next;
  });
  if (!changed) {
    return state;
  }
  return { ...state, nightlies };
}

function fetchProjectedReleases(options) {
  if (options["releases-file"]) {
    return JSON.parse(readFileSync(options["releases-file"], "utf8"));
  }
  return JSON.parse(
    execFileSync(
      "gh",
      [
        "api",
        `repos/${requireOption(options, "repository")}/releases?per_page=100`,
        "--jq",
        RELEASES_JQ_FILTER,
      ],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    ),
  );
}

function runFindStateReleaseCommand(options) {
  const releases = fetchProjectedReleases(options);
  const { stateRelease, existingTags, draftTags } = selectLatestStateRelease(releases);
  let lookup = "";
  if (stateRelease) {
    lookup = getReleaseLookupTag(stateRelease);
  }
  writeOutputs({
    lookup,
    tag: stateRelease?.tag_name ?? "",
    existing_tags: existingTags.join(" "),
    draft_tags: draftTags.join(" "),
  });
}

function runFindReleaseCommand(options) {
  const releases = fetchProjectedReleases(options);
  const target = findReleaseByTag(releases, requireOption(options, "tag"));
  if (target) {
    process.stdout.write(`${getReleaseLookupTag(target)}\n`);
  }
}

function runPlanCommand(options) {
  const statePath = requireOption(options, "state");
  const stableTag = requireOption(options, "stable-tag");
  const existingTags = (options["existing-tags"] ?? "").split(/\s+/).filter(Boolean);
  const draftTags = (options["draft-tags"] ?? "").split(/\s+/).filter(Boolean);
  const git = createGit(options.cwd ?? process.cwd());
  const source = options.source || resolveMainHead(git);
  const plan = planNightly({
    state: reconcileDraftReleases(readState(statePath), draftTags),
    git,
    source,
    stable: {
      tag: stableTag,
      version: parseReleaseVersion(stableTag.replace(/^v/, "")).version,
    },
    now: options.now ? new Date(options.now) : new Date(),
    existingTags,
  });
  writeFileSync(statePath, serializeNightlyState(plan.state));
  if (plan.action === "skip") {
    const outputs = {
      action: "skip",
      reason: plan.reason,
      target_version: plan.targetVersion ?? "",
    };
    if (hasPendingIosBuilds(plan.state)) {
      outputs.has_pending_ios = "true";
    }
    writeOutputs(outputs);
    return;
  }
  writeOutputs({
    action: "build",
    version: plan.version,
    tag: nightlyReleaseTag(plan.version),
    commit: plan.commit,
    platforms: plan.platforms.join(" "),
  });
}

function runRetryCommand(options) {
  const statePath = requireOption(options, "state");
  const draftTags = (options["draft-tags"] ?? "").split(/\s+/).filter(Boolean);
  let existingReleaseTags;
  if (Object.hasOwn(options, "existing-tags")) {
    existingReleaseTags = new Set((options["existing-tags"] ?? "").split(/\s+/).filter(Boolean));
  }
  const reconciledState = reconcileDraftReleases(readState(statePath), draftTags);
  const retry = retryNightly(reconciledState, requireOption(options, "version"), {
    existingReleaseTags,
  });
  if (retry.action === "skip") {
    writeOutputs({ action: "skip", reason: retry.reason });
    return;
  }
  writeOutputs({
    action: "build",
    version: retry.version,
    tag: nightlyReleaseTag(retry.version),
    commit: retry.commit,
    platforms: retry.platforms.join(" "),
  });
}

const CLI_COMMANDS = {
  "find-state-release": runFindStateReleaseCommand,
  "find-release": runFindReleaseCommand,
  plan: runPlanCommand,
  retry: runRetryCommand,
  "find-desktop-run": (options) => {
    const runId = findReusableDesktopRun({
      version: requireOption(options, "version"),
      platforms: requireOption(options, "platforms").split(/\s+/).filter(Boolean),
      ...createGhRunLookup(requireOption(options, "repository"), "desktop-release.yml"),
    });
    if (runId !== null) {
      process.stdout.write(`${runId}\n`);
    }
  },
  "find-android-run": (options) => {
    const runId = findReusableAndroidRun({
      version: requireOption(options, "version"),
      ...createGhRunLookup(requireOption(options, "repository"), "android-apk-release.yml"),
    });
    if (runId !== null) {
      process.stdout.write(`${runId}\n`);
    }
  },
  "testflight-changelog": (options) => {
    const text = renderTestFlightChangelog(readState(requireOption(options, "state")), {
      version: requireOption(options, "version"),
    });
    process.stdout.write(`${text}\n`);
  },
  "parse-ios-result": (options) => {
    const raw = readFileSync(requireOption(options, "file"), "utf8");
    process.stdout.write(`${JSON.stringify(parseEasIosWorkflowResult(raw))}\n`);
  },
  notes: (options) => {
    process.stdout.write(
      renderNightlyNotes(readState(requireOption(options, "state")), {
        repository: requireOption(options, "repository"),
        version: options.version,
      }),
    );
  },
};

function runCommand(command, options) {
  const handler = CLI_COMMANDS[command];
  if (!handler) {
    throw new Error(`Unknown command "${command}".`);
  }
  handler(options);
}

if (isMainModule(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  runCommand(command, parseOptions(rest));
}
