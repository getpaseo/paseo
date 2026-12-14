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
  NIGHTLY_RELEASE_TAG,
  NIGHTLY_VERSION_SOURCE,
  parseReleaseVersion,
} from "./release-version-utils.mjs";

export { NIGHTLY_RELEASE_TAG };
export const NIGHTLY_STATE_ASSET = "nightly.json";
export const NIGHTLY_PLATFORMS = ["macos", "windows", "linux", "npm"];
export const DESKTOP_PLATFORM_ARTIFACTS = {
  macos: ["desktop-macos-arm64", "desktop-macos-x64"],
  windows: ["desktop-windows"],
  linux: ["desktop-linux"],
};
export const NIGHTLY_KEPT_BUILDS = 7;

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

/** Whether any platform offered this Nightly. A planned Nightly whose builds all failed never reached testers. */
function isPublished(nightly) {
  return Object.keys(nightly.platforms).length > 0;
}

function newestPublished(state) {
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

/**
 * What tonight's run does. It skips when the newest published Nightly already
 * has main's commit. Otherwise it names the next version and records the new
 * entry before anything builds, so a failed platform can be retried from the
 * same commit after main moves on. Notes compare with the newest Nightly a
 * platform published, because a Nightly that failed everywhere reached nobody.
 */
export function planNightly({ state, git, source, stable, now }) {
  const previous = newestPublished(state);
  if (previous?.commit === source) {
    return {
      action: "skip",
      reason: `main is still at ${source.slice(0, 12)}, published as ${previous.version}.`,
      state,
    };
  }

  const version = computeNightlyVersion({
    stableVersion: stable.version,
    date: now,
    publishedVersions: state.nightlies.map((nightly) => nightly.version),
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
    platforms: NIGHTLY_PLATFORMS,
    state: { ...state, nightlies: [entry, ...state.nightlies] },
  };
}

/**
 * Rebuilds a recorded Nightly from its recorded commit, for the platforms that
 * never published it. Platforms that did keep their live files untouched.
 */
export function retryNightly(state, version) {
  const entry = findNightly(state, version);
  const platforms = NIGHTLY_PLATFORMS.filter((platform) => !entry.platforms[platform]);
  if (platforms.length === 0) {
    return { action: "skip", reason: `${version} is already available on every platform.` };
  }
  return { action: "build", version: entry.version, commit: entry.commit, platforms };
}

/**
 * Finds the newest `desktop-release.yml` run for `version` that still has
 * non-expired artifacts for every missing desktop platform. Walks all matching
 * runs newest-to-oldest so an early failed retry with zero artifacts does not
 * mask an earlier run whose artifacts are still valid.
 */
export function findReusableDesktopRun({ version, platforms, listRuns, listRunArtifacts }) {
  const requiredArtifacts = platforms
    .filter((platform) => platform in DESKTOP_PLATFORM_ARTIFACTS)
    .flatMap((platform) => DESKTOP_PLATFORM_ARTIFACTS[platform]);
  if (requiredArtifacts.length === 0) {
    return null;
  }
  const expectedTitle = `Desktop Nightly ${version}`;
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

/**
 * The rolling release body: the newest published Nightly's notes and what
 * each platform has. Pass `version` to preview a planned Nightly's notes.
 */
export function renderNightlyNotes(state, { repository, version }) {
  const newest = version ? findNightly(state, version) : newestPublished(state);
  if (!newest) {
    return "No Nightly has been published yet.";
  }
  const source = `https://github.com/${repository}`;

  const lines = [
    `A new Nightly is built from main on days it changes. Things may break. Choose Stable if you rely on Paseo for everyday work.`,
    "",
    `**${newest.version}** from [\`${newest.commit.slice(0, 12)}\`](${source}/commit/${newest.commit}), built ${newest.createdAt}.`,
    "",
    // GitHub's "Source code" downloads on this release follow its tag, not this Nightly.
    `Source code: [browse](${source}/tree/${newest.commit}) · [download](${source}/archive/${newest.commit}.tar.gz). The Source code archives below are not this Nightly.`,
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
      formatPullRequestList(state, newest.notes.sinceNightly, repository),
    );
  }
  lines.push(
    "",
    `### Since Stable ${newest.stable.version}`,
    "",
    formatPullRequestList(state, newest.notes.sinceStable, repository),
    "",
    `Every Nightly, its commit and its notes are kept in \`${NIGHTLY_STATE_ASSET}\` on this release.`,
  );
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Download rotation
// ---------------------------------------------------------------------------

const VERSIONED_ASSET = new RegExp(
  `^(?:Paseo-(?:Setup-)?|SHA256SUMS-)(?<version>${NIGHTLY_VERSION_SOURCE})[-.]`,
);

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
  switch (command) {
    case "plan": {
      const statePath = requireOption(options, "state");
      const stableTag = requireOption(options, "stable-tag");
      const git = createGit(options.cwd ?? process.cwd());
      const source = options.source || resolveMainHead(git);
      const plan = planNightly({
        state: readState(statePath),
        git,
        source,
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
      writeOutputs({
        action: "build",
        version: plan.version,
        commit: plan.commit,
        platforms: plan.platforms.join(" "),
      });
      return;
    }
    case "retry": {
      const statePath = requireOption(options, "state");
      const retry = retryNightly(readState(statePath), requireOption(options, "version"));
      if (retry.action === "skip") {
        writeOutputs({ action: "skip", reason: retry.reason });
        return;
      }
      writeOutputs({
        action: "build",
        version: retry.version,
        commit: retry.commit,
        platforms: retry.platforms.join(" "),
      });
      return;
    }
    case "find-desktop-run": {
      const repository = requireOption(options, "repository");
      const version = requireOption(options, "version");
      const platforms = requireOption(options, "platforms").split(/\s+/).filter(Boolean);
      const runId = findReusableDesktopRun({
        version,
        platforms,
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
                "desktop-release.yml",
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
      });
      if (runId !== null) {
        process.stdout.write(`${runId}\n`);
      }
      return;
    }
    case "record": {
      const statePath = requireOption(options, "state");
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
      const statePath = requireOption(options, "state");
      process.stdout.write(
        renderNightlyNotes(readState(statePath), {
          repository: requireOption(options, "repository"),
          version: options.version,
        }),
      );
      return;
    }
    case "rotate": {
      const statePath = requireOption(options, "state");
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
