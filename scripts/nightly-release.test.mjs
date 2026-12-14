import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createGit,
  emptyNightlyState,
  listRotatedAssets,
  NIGHTLY_RELEASE_TAG,
  getNightlyBuildInfo,
  planNightly,
  platformHead,
  recordAvailability,
  renderNightlyNotes,
} from "./nightly-release.mjs";

const scriptPath = fileURLToPath(new URL("./nightly-release.mjs", import.meta.url));

/** A throwaway repository shaped like getpaseo/paseo: squash merges on main, Stable on release branches. */
function createRepository() {
  const directory = mkdtempSync(path.join(tmpdir(), "paseo-nightly-"));
  const git = createGit(directory);
  git(["init", "--quiet", "--initial-branch=main"]);
  git(["config", "user.email", "nightly@example.com"]);
  git(["config", "user.name", "Nightly Test"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "tag.gpgsign", "false"]);

  let counter = 0;
  const commit = (subject) => {
    counter += 1;
    writeFileSync(path.join(directory, `change-${counter}.txt`), subject);
    git(["add", "."]);
    git(["commit", "--quiet", "-m", subject]);
    return git(["rev-parse", "HEAD"]).trim();
  };
  const head = () => git(["rev-parse", "HEAD"]).trim();

  return {
    directory,
    git,
    commit,
    head,
    /** Merge a pull request into main as a squash commit. */
    merge(number, title) {
      git(["checkout", "--quiet", "main"]);
      return commit(`${title} (#${number})`);
    },
    /** Cut Stable from `baseTag`, cherry-picking main commits onto the release branch. */
    cutStable(version, { baseTag, cherryPicks = [] }) {
      git(["checkout", "--quiet", "-b", `release/v${version}`, baseTag]);
      for (const sha of cherryPicks) {
        git(["cherry-pick", "--quiet", sha]);
      }
      commit(`chore(release): cut ${version}`);
      git(["tag", `v${version}`]);
      git(["checkout", "--quiet", "main"]);
    },
    cleanup() {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function nightAt(day) {
  return new Date(`2026-12-${day}T23:00:00.000Z`);
}

function plan(repository, state, { stable, day }) {
  return planNightly({
    state,
    git: repository.git,
    source: repository.head(),
    stable: { version: stable, tag: `v${stable}` },
    now: nightAt(day),
  });
}

function titles(pullRequests) {
  return pullRequests.map((pullRequest) => `#${pullRequest.number} ${pullRequest.title}`);
}

function recordAll(state, version, day, platforms = ["macos", "windows", "linux", "npm"]) {
  let next = state;
  for (const platform of platforms) {
    next = recordAvailability(next, { version, platform, at: nightAt(day) }).state;
  }
  return next;
}

/**
 * The cycle from the plan. Stable is 0.21.2. Monday a sidebar change merges,
 * Tuesday a reconnect fix. Wednesday morning Stable 0.21.3 ships the fix alone
 * by cherry-pick, and the sidebar waits in Nightly.
 */
function runReleaseCycle() {
  const repository = createRepository();
  repository.commit("Initial commit");
  repository.cutStable("0.21.2", { baseTag: "main" });
  repository.merge(100, "chore(release): reconcile 0.21.2");

  repository.merge(201, "Move workspaces into a collapsible sidebar");
  const monday = plan(repository, emptyNightlyState(), { stable: "0.21.2", day: 14 });
  const mondayState = recordAll(monday.state, monday.version, 14);

  const fix = repository.merge(202, "Reconnect after the laptop wakes from sleep");
  const tuesday = plan(repository, mondayState, { stable: "0.21.2", day: 15 });
  const tuesdayState = recordAll(tuesday.state, tuesday.version, 15);

  repository.cutStable("0.21.3", { baseTag: "v0.21.2", cherryPicks: [fix] });
  repository.merge(203, "chore(release): reconcile 0.21.3");
  const wednesday = plan(repository, tuesdayState, { stable: "0.21.3", day: 16 });

  return { repository, monday, tuesday, tuesdayState, wednesday };
}

test("one release cycle: versions, notes since Nightly and Stable, and a cherry-picked fix", () => {
  const { repository, monday, tuesday, wednesday } = runReleaseCycle();
  try {
    assert.equal(monday.version, "0.21.3-nightly.20261214.1");
    const mondayEntry = monday.state.nightlies[0];
    assert.equal(mondayEntry.notes.sinceNightly, null, "the first Nightly shows only Since Stable");
    assert.deepEqual(titles(mondayEntry.notes.sinceStable), [
      "#201 Move workspaces into a collapsible sidebar",
    ]);

    assert.equal(tuesday.version, "0.21.3-nightly.20261215.1");
    const tuesdayEntry = tuesday.state.nightlies[0];
    assert.deepEqual(titles(tuesdayEntry.notes.sinceNightly), [
      "#202 Reconnect after the laptop wakes from sleep",
    ]);
    assert.deepEqual(titles(tuesdayEntry.notes.sinceStable), [
      "#202 Reconnect after the laptop wakes from sleep",
      "#201 Move workspaces into a collapsible sidebar",
    ]);

    // The fix shipped in 0.21.3 under a different commit; only the sidebar is left.
    assert.equal(wednesday.version, "0.21.4-nightly.20261216.1");
    const wednesdayEntry = wednesday.state.nightlies[0];
    assert.deepEqual(wednesdayEntry.stable, { version: "0.21.3", tag: "v0.21.3" });
    assert.deepEqual(titles(wednesdayEntry.notes.sinceStable), [
      "#201 Move workspaces into a collapsible sidebar",
    ]);
    assert.deepEqual(wednesdayEntry.notes.sinceStable[0].firstNightly, {
      version: "0.21.3-nightly.20261214.1",
      createdAt: "2026-12-14T23:00:00.000Z",
    });
  } finally {
    repository.cleanup();
  }
});

test("notes render the same text for the same record", () => {
  const { repository, tuesday } = runReleaseCycle();
  try {
    const state = recordAll(tuesday.state, tuesday.version, 15);
    const first = renderNightlyNotes(state, { repository: "getpaseo/paseo" });
    const second = renderNightlyNotes(structuredClone(state), { repository: "getpaseo/paseo" });
    assert.equal(first, second);
    assert.match(
      first,
      /### Since last Nightly 0\.21\.3-nightly\.20261214\.1\n\n- Reconnect after/,
    );
    assert.match(first, /### Since Stable 0\.21\.2\n\n- Reconnect after the laptop wakes/);
    assert.match(
      first,
      /Move workspaces into a collapsible sidebar \(\[#201\]\(.*\)\) · first in Nightly Mon, Dec 14/,
    );
  } finally {
    repository.cleanup();
  }
});

test("a night without changes on main builds nothing", () => {
  const { repository, tuesdayState } = runReleaseCycle();
  try {
    repository.git(["checkout", "--quiet", tuesdayState.nightlies[0].commit]);
    const quiet = plan(repository, tuesdayState, { stable: "0.21.2", day: 16 });
    assert.equal(quiet.action, "skip");
    assert.equal(quiet.state, tuesdayState);
  } finally {
    repository.cleanup();
  }
});

test("a second run the same day counts up the build number", () => {
  const repository = createRepository();
  try {
    repository.commit("Initial commit");
    repository.cutStable("0.21.2", { baseTag: "main" });
    repository.merge(201, "Move workspaces into a collapsible sidebar");
    const first = plan(repository, emptyNightlyState(), { stable: "0.21.2", day: 14 });

    const unchanged = plan(repository, first.state, { stable: "0.21.2", day: 14 });
    assert.equal(unchanged.action, "skip");

    repository.merge(202, "Reconnect after the laptop wakes from sleep");
    const second = plan(repository, first.state, { stable: "0.21.2", day: 14 });
    assert.equal(second.version, "0.21.3-nightly.20261214.2");
    assert.deepEqual(titles(second.state.nightlies[0].notes.sinceNightly), [
      "#202 Reconnect after the laptop wakes from sleep",
    ]);
  } finally {
    repository.cleanup();
  }
});

test("a late retry keeps its downloads but never replaces a newer build", () => {
  const { repository, monday, tuesday } = runReleaseCycle();
  try {
    // Tuesday's macOS build failed while the other platforms shipped.
    let state = recordAll(tuesday.state, monday.version, 14);
    state = recordAll(state, tuesday.version, 15, ["windows", "linux", "npm"]);
    assert.equal(platformHead(state, "macos").version, monday.version);
    assert.equal(platformHead(state, "linux").version, tuesday.version);

    // Wednesday's Nightly ships on macOS before Tuesday's retry finishes.
    repository.merge(204, "Show the branch in the window title");
    const wednesday = plan(repository, state, { stable: "0.21.2", day: 16 });
    state = recordAll(wednesday.state, wednesday.version, 16, ["macos"]);

    const retry = recordAvailability(state, {
      version: tuesday.version,
      platform: "macos",
      at: new Date("2026-12-17T01:00:00.000Z"),
    });
    assert.equal(retry.becomesHead, false);
    assert.equal(platformHead(retry.state, "macos").version, wednesday.version);
    assert.deepEqual(retry.state.nightlies[1].platforms.macos, {
      availableAt: "2026-12-17T01:00:00.000Z",
    });

    const onTime = recordAvailability(state, {
      version: wednesday.version,
      platform: "linux",
      at: nightAt(16),
    });
    assert.equal(onTime.becomesHead, true);
  } finally {
    repository.cleanup();
  }
});

function withPlannedNightly(state, version, day) {
  const nightly = {
    version,
    commit: `${day}`.repeat(40).slice(0, 40),
    createdAt: `2026-12-0${day}T23:00:00.000Z`,
    stable: { version: "0.21.2", tag: "v0.21.2" },
    previous: null,
    notes: { sinceNightly: null, sinceStable: [] },
    platforms: {},
  };
  return { ...state, nightlies: [nightly, ...state.nightlies] };
}

test("rotation keeps the newest builds and each platform's current build", () => {
  let state = emptyNightlyState();
  const versions = [];
  for (let day = 1; day <= 9; day += 1) {
    const version = `0.21.3-nightly.202612${String(day).padStart(2, "0")}.1`;
    versions.push(version);
    state = withPlannedNightly(state, version, day);
    // Windows has been failing since the first Nightly.
    const platforms = day === 1 ? ["macos", "windows", "linux"] : ["macos", "linux"];
    state = recordAll(state, version, `0${day}`, platforms);
  }

  const assets = versions.flatMap((version) => [
    `Paseo-${version}-arm64.dmg`,
    `Paseo-${version}-x86_64.AppImage`,
    `Paseo-Setup-${version}-x64.exe`,
    `SHA256SUMS-${version}-desktop-linux.txt`,
  ]);
  assets.push("nightly-mac.yml", "nightly.yml", "nightly-linux.yml", "nightly.json");

  const rotated = listRotatedAssets(state, assets, { keep: 7 });
  assert.deepEqual(rotated, [
    "Paseo-0.21.3-nightly.20261202.1-arm64.dmg",
    "Paseo-0.21.3-nightly.20261202.1-x86_64.AppImage",
    "Paseo-Setup-0.21.3-nightly.20261202.1-x64.exe",
    "SHA256SUMS-0.21.3-nightly.20261202.1-desktop-linux.txt",
  ]);
});

test("the command line plans, retries, records and renders from nightly.json", () => {
  const repository = createRepository();
  const statePath = path.join(repository.directory, "nightly.json");
  const run = (args) =>
    execFileSync("node", [scriptPath, ...args], { cwd: repository.directory, encoding: "utf8" });
  try {
    repository.commit("Initial commit");
    repository.cutStable("0.21.2", { baseTag: "main" });
    repository.merge(201, "Move workspaces into a collapsible sidebar");
    writeFileSync(statePath, "");

    const source = repository.head();
    const planOutput = run([
      "plan",
      "--state",
      statePath,
      "--source",
      source,
      "--stable-tag",
      "v0.21.2",
      "--now",
      "2026-12-14T23:00:00.000Z",
    ]);
    assert.equal(planOutput, `action=build\nversion=0.21.3-nightly.20261214.1\ncommit=${source}\n`);

    assert.equal(
      run(["plan", "--state", statePath, "--source", source, "--stable-tag", "v0.21.2"]),
      `action=skip\nreason=main is still at ${source.slice(0, 12)}, built as 0.21.3-nightly.20261214.1.\n`,
    );

    repository.merge(202, "Reconnect after the laptop wakes from sleep");
    assert.equal(
      run(["retry", "--state", statePath, "--version", "0.21.3-nightly.20261214.1"]),
      `action=build\nversion=0.21.3-nightly.20261214.1\ncommit=${source}\n`,
    );

    assert.equal(
      run([
        "record",
        "--state",
        statePath,
        "--version",
        "0.21.3-nightly.20261214.1",
        "--platform",
        "linux",
      ]),
      "becomes_head=true\n",
    );
    const notes = run(["notes", "--state", statePath, "--repository", "getpaseo/paseo"]);
    assert.match(notes, /\| Linux \| 0\.21\.3-nightly\.20261214\.1 \|/);
    assert.match(notes, /\| macOS \| Not available \| \|/);
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).nightlies.length, 1);
  } finally {
    repository.cleanup();
  }
});

test("the rolling release tag is never a v* release tag", () => {
  assert.doesNotMatch(NIGHTLY_RELEASE_TAG, /^v/);
});

test("a Nightly desktop build reads the nightly channel and belongs to the rolling release", () => {
  const info = getNightlyBuildInfo("0.21.4-nightly.20261216.1");
  assert.equal(info.releaseTag, NIGHTLY_RELEASE_TAG);
  assert.equal(info.releaseChannel, "nightly");
  assert.equal(info.releaseType, "prerelease");
  assert.equal(info.version, "0.21.4-nightly.20261216.1");
  assert.throws(() => getNightlyBuildInfo("0.21.4"), /not a Nightly version/);
  assert.throws(() => getNightlyBuildInfo("0.21.4-beta.1"), /not a Nightly version/);
});
