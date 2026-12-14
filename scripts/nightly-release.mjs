// The Nightly release record and the decisions the Nightly workflow makes from
// it. Every Nightly lives on one rolling GitHub prerelease (NIGHTLY_RELEASE_TAG).
// Its `nightly.json` asset is the record: one entry per Nightly with the source
// commit, the Stable it follows, its notes, and when each platform became
// available. The workflow only moves files; this module decides what they say.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import { isMainModule } from "./is-main-module.mjs";
import {
  compareReleaseVersions,
  computeNightlyVersion,
  parseReleaseVersion,
} from "./release-version-utils.mjs";

// Semver-shaped with a custom prerelease channel and no `v`, so neither the
// v* tag filters nor the Beta updater shipped before Nightly treat it as a
// release: electron-updater skips prerelease channels other than alpha/beta.
export const NIGHTLY_RELEASE_TAG = "0.0.0-nightly";
export const NIGHTLY_STATE_ASSET = "nightly.json";
export const NIGHTLY_PLATFORMS = ["macos", "windows", "linux", "npm"];
export const NIGHTLY_KEPT_BUILDS = 7;

/**
 * Release metadata for a desktop build of a Nightly, in the shape
 * `getReleaseInfoFromSourceTag` gives a tagged release. The build reads the
 * `nightly` update channel and its files belong to the rolling release.
 */
export function getNightlyBuildInfo(version) {
  const parsed = parseReleaseVersion(version);
  if (!parsed.isNightly) {
    throw new Error(`${version} is not a Nightly version.`);
  }
  return {
    sourceTag: NIGHTLY_RELEASE_TAG,
    releaseTag: NIGHTLY_RELEASE_TAG,
    version: parsed.version,
    baseVersion: parsed.baseVersion,
    prerelease: parsed.prerelease,
    isPrerelease: true,
    isBeta: false,
    releaseType: "prerelease",
    releaseChannel: "nightly",
    isSmokeTag: false,
  };
}

const STATE_SCHEMA_VERSION = 1;
const PULL_REQUEST_SUBJECT = /^(?<title>.+?) \(#(?<number>\d+)\)$/;
const RELEASE_CHORE_SUBJECT = /^chore\(release\)/;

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

function firstNightlyOf(state, number) {
  const oldestFirst = state.nightlies.toReversed();
  const first = oldestFirst.find((nightly) =>
    nightly.notes.sinceStable.some((pullRequest) => pullRequest.number === number),
  );
  return first ? { version: first.version, createdAt: first.createdAt } : null;
}

/**
 * What tonight's run does. It skips when main has not moved since the newest
 * Nightly. Otherwise it names the next version and records the new entry
 * before anything builds, so a failed platform can be retried from the same
 * commit after main moves on.
 */
export function planNightly({ state, git, source, stable, now }) {
  const newest = state.nightlies[0] ?? null;
  if (newest?.commit === source) {
    return {
      action: "skip",
      reason: `main is still at ${source.slice(0, 12)}, built as ${newest.version}.`,
      state,
    };
  }

  const version = computeNightlyVersion({
    stableVersion: stable.version,
    date: now,
    publishedVersions: state.nightlies.map((nightly) => nightly.version),
  });
  const createdAt = now.toISOString();
  const sinceStable = listChangesSinceStable(git, { source, stableTag: stable.tag }).map(
    ({ number, title }) => ({
      number,
      title,
      firstNightly: firstNightlyOf(state, number) ?? { version, createdAt },
    }),
  );
  const sinceNightly = newest
    ? listPullRequests(git, `${newest.commit}..${source}`).map((pullRequest) => pullRequest.number)
    : null;

  const entry = {
    version,
    commit: source,
    createdAt,
    stable: { version: stable.version, tag: stable.tag },
    previous: newest ? { version: newest.version, commit: newest.commit } : null,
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
    state: { ...state, nightlies: [entry, ...state.nightlies] },
  };
}

// ---------------------------------------------------------------------------
// Platform availability
// ---------------------------------------------------------------------------

/** The newest Nightly that is available on `platform`, or null. */
export function platformHead(state, platform) {
  assertPlatform(platform);
  return state.nightlies.find((nightly) => nightly.platforms[platform]) ?? null;
}

/**
 * Records that `version` became available on `platform` and says whether its
 * update manifest may replace the published one. A retry of an older Nightly
 * that finishes after a newer one keeps its downloads, but never takes the
 * platform back to an older build.
 */
export function recordAvailability(state, { version, platform, at }) {
  assertPlatform(platform);
  const entry = findNightly(state, version);
  const head = platformHead(state, platform);
  const becomesHead = head === null || compareReleaseVersions(version, head.version) >= 0;
  const nightlies = state.nightlies.map((nightly) =>
    nightly === entry
      ? {
          ...nightly,
          platforms: {
            ...nightly.platforms,
            [platform]: nightly.platforms[platform] ?? { availableAt: at.toISOString() },
          },
        }
      : nightly,
  );
  return { state: { ...state, nightlies }, becomesHead };
}

// ---------------------------------------------------------------------------
// Release body
// ---------------------------------------------------------------------------

const PLATFORM_LABELS = { macos: "macOS", windows: "Windows", linux: "Linux", npm: "npm" };

function formatDay(isoDate) {
  return new Date(isoDate).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function formatPullRequest(pullRequest, repository) {
  const link = `[#${pullRequest.number}](https://github.com/${repository}/pull/${pullRequest.number})`;
  const first = pullRequest.firstNightly
    ? ` · first in Nightly ${formatDay(pullRequest.firstNightly.createdAt)}`
    : "";
  return `- ${pullRequest.title} (${link})${first}`;
}

function formatPullRequestList(pullRequests, repository) {
  if (pullRequests.length === 0) {
    return "No pull requests.";
  }
  return pullRequests.map((pullRequest) => formatPullRequest(pullRequest, repository)).join("\n");
}

/** The rolling release body: tonight's notes and what each platform has. */
export function renderNightlyNotes(state, { repository }) {
  const newest = state.nightlies[0];
  if (!newest) {
    return "No Nightly has been published yet.";
  }

  const lines = [
    `A new Nightly is built from main on days it changes. Things may break. Choose Stable if you rely on Paseo for everyday work.`,
    "",
    `**${newest.version}** from [\`${newest.commit.slice(0, 12)}\`](https://github.com/${repository}/commit/${newest.commit}), built ${newest.createdAt}.`,
    "",
    "| Platform | Nightly | Available since |",
    "| --- | --- | --- |",
  ];
  for (const platform of NIGHTLY_PLATFORMS) {
    const head = platformHead(state, platform);
    lines.push(
      head
        ? `| ${PLATFORM_LABELS[platform]} | ${head.version} | ${head.platforms[platform].availableAt} |`
        : `| ${PLATFORM_LABELS[platform]} | Not available | |`,
    );
  }

  if (newest.notes.sinceNightly !== null && newest.previous) {
    lines.push(
      "",
      `### Since last Nightly ${newest.previous.version}`,
      "",
      formatPullRequestList(newest.notes.sinceNightly, repository),
    );
  }
  lines.push(
    "",
    `### Since Stable ${newest.stable.version}`,
    "",
    formatPullRequestList(newest.notes.sinceStable, repository),
    "",
    `Every Nightly, its commit and its notes are kept in \`${NIGHTLY_STATE_ASSET}\` on this release.`,
  );
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Download rotation
// ---------------------------------------------------------------------------

const VERSIONED_ASSET =
  /^(?:Paseo-(?:Setup-)?|SHA256SUMS-)(?<version>\d+\.\d+\.\d+-nightly\.\d{8}\.\d+)[-.]/;

/**
 * Release assets to delete: downloads of Nightlies older than the newest
 * `keep`, except a build that is still the newest on some platform. The
 * record in nightly.json is never rotated.
 */
export function listRotatedAssets(state, assetNames, { keep = NIGHTLY_KEPT_BUILDS } = {}) {
  const retained = new Set(state.nightlies.slice(0, keep).map((nightly) => nightly.version));
  for (const platform of NIGHTLY_PLATFORMS) {
    const head = platformHead(state, platform);
    if (head) {
      retained.add(head.version);
    }
  }
  return assetNames.filter((name) => {
    const version = name.match(VERSIONED_ASSET)?.groups?.version;
    return version !== undefined && !retained.has(version);
  });
}

// ---------------------------------------------------------------------------
// Command line, used by .github/workflows/nightly.yml
// ---------------------------------------------------------------------------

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

function readState(path) {
  return parseNightlyState(readFileSync(path, "utf8"));
}

function writeOutputs(outputs) {
  for (const [key, value] of Object.entries(outputs)) {
    process.stdout.write(`${key}=${value}\n`);
  }
}

function runCommand(command, options) {
  const statePath = requireOption(options, "state");
  switch (command) {
    case "plan": {
      const stableTag = requireOption(options, "stable-tag");
      const plan = planNightly({
        state: readState(statePath),
        git: createGit(options.cwd ?? process.cwd()),
        source: requireOption(options, "source"),
        stable: {
          tag: stableTag,
          version: parseReleaseVersion(stableTag.replace(/^v/, "")).version,
        },
        now: options.now ? new Date(options.now) : new Date(),
      });
      writeFileSync(statePath, serializeNightlyState(plan.state));
      if (plan.action === "skip") {
        writeOutputs({ action: "skip", reason: plan.reason });
        return;
      }
      writeOutputs({ action: "build", version: plan.version, commit: plan.commit });
      return;
    }
    case "retry": {
      const entry = findNightly(readState(statePath), requireOption(options, "version"));
      writeOutputs({ action: "build", version: entry.version, commit: entry.commit });
      return;
    }
    case "record": {
      const result = recordAvailability(readState(statePath), {
        version: requireOption(options, "version"),
        platform: requireOption(options, "platform"),
        at: options.at ? new Date(options.at) : new Date(),
      });
      writeFileSync(statePath, serializeNightlyState(result.state));
      writeOutputs({ becomes_head: String(result.becomesHead) });
      return;
    }
    case "notes": {
      process.stdout.write(
        renderNightlyNotes(readState(statePath), {
          repository: requireOption(options, "repository"),
        }),
      );
      return;
    }
    case "rotate": {
      const assetNames = readFileSync(requireOption(options, "assets"), "utf8")
        .split("\n")
        .map((name) => name.trim())
        .filter(Boolean);
      const keep = options.keep ? Number.parseInt(options.keep, 10) : NIGHTLY_KEPT_BUILDS;
      for (const name of listRotatedAssets(readState(statePath), assetNames, { keep })) {
        process.stdout.write(`${name}\n`);
      }
      return;
    }
    default:
      throw new Error(`Unknown command "${command}".`);
  }
}

if (isMainModule(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  runCommand(command, parseOptions(rest));
}
