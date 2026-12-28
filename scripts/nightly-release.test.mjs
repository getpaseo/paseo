import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ANDROID_PLATFORM_ARTIFACTS,
  backfillApprovedIosBuilds,
  createGit,
  DESKTOP_PLATFORM_ARTIFACTS,
  emptyNightlyState,
  findReleaseByTag,
  findReusableAndroidRun,
  findReusableDesktopRun,
  isNightlyReleaseTag,
  listPrunedNightlyReleases,
  markReleasePublished,
  nightlyReleaseTag,
  parseEasIosWorkflowResult,
  parseNightlyState,
  planNightly,
  platformHead,
  reconcileDraftReleases,
  recordAvailability,
  recordPendingPlatform,
  recordStagedPlatform,
  renderNightlyNotes,
  renderTestFlightChangelog,
  retryNightly,
  selectLatestStateRelease,
  serializeNightlyState,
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
  const at = nightAt(day);
  let next = state;
  const hasDesktopTrio = ["macos", "windows", "linux"].every((p) => platforms.includes(p));
  if (hasDesktopTrio) {
    next = markReleasePublished(next, { version, at, platforms }).state;
    return next;
  }
  for (const platform of platforms) {
    next = recordAvailability(next, { version, platform, at }).state;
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
    assert.match(
      renderNightlyNotes(recordAll(wednesday.state, wednesday.version, 16), {
        repository: "getpaseo/paseo",
      }),
      /Move workspaces into a collapsible sidebar \(\[#201\]\(https:\/\/github\.com\/getpaseo\/paseo\/pull\/201\)\)/,
    );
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
    const sidebar =
      "- Move workspaces into a collapsible sidebar ([#201](https://github.com/getpaseo/paseo/pull/201))";
    const reconnect =
      "- Reconnect after the laptop wakes from sleep ([#202](https://github.com/getpaseo/paseo/pull/202))";
    assert.equal(
      first.slice(first.indexOf("## Changes")),
      [
        "## Changes",
        "",
        "<details>",
        "<summary>Changes since v0.21.3-nightly.20261214.1 (1 pull request)</summary>",
        "",
        reconnect,
        "",
        "</details>",
        "",
        "<details>",
        "<summary>All changes since Stable 0.21.2 (2 pull requests)</summary>",
        "",
        reconnect,
        sidebar,
        "",
        "</details>",
        "",
      ].join("\n"),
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
    const published = recordAll(first.state, first.version, 14);

    const unchanged = plan(repository, published, { stable: "0.21.2", day: 14 });
    assert.equal(unchanged.action, "skip");

    repository.merge(202, "Reconnect after the laptop wakes from sleep");
    const second = plan(repository, published, { stable: "0.21.2", day: 14 });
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

test("a Nightly that published nowhere is not a baseline and does not block the next run", () => {
  const repository = createRepository();
  try {
    repository.commit("Initial commit");
    repository.cutStable("0.21.2", { baseTag: "main" });
    repository.merge(201, "Move workspaces into a collapsible sidebar");
    // Monday's run records its plan, then every platform fails.
    const monday = plan(repository, emptyNightlyState(), { stable: "0.21.2", day: 14 });
    assert.equal(
      renderNightlyNotes(monday.state, { repository: "getpaseo/paseo" }),
      "No Nightly has been published yet.",
    );

    // main has not moved, but nothing reached testers, so Tuesday builds again.
    const tuesday = plan(repository, monday.state, { stable: "0.21.2", day: 15 });
    assert.equal(tuesday.action, "build");
    assert.equal(tuesday.version, "0.21.3-nightly.20261215.1");
    const tuesdayEntry = tuesday.state.nightlies[0];
    assert.equal(tuesdayEntry.previous, null, "a failed Nightly is not the previous one");
    assert.equal(tuesdayEntry.notes.sinceNightly, null);

    const tuesdayState = recordAll(tuesday.state, tuesday.version, 15);
    const notes = renderNightlyNotes(tuesdayState, { repository: "getpaseo/paseo" });
    assert.match(
      notes,
      /<details>\n<summary>All changes since Stable 0\.21\.2 \(1 pull request\)<\/summary>\n\n- Move workspaces into a collapsible sidebar \(\[#201\]\(https:\/\/github\.com\/getpaseo\/paseo\/pull\/201\)\)\n\n<\/details>\n$/,
    );
    assert.doesNotMatch(notes, /Changes since v0\.21\.3-nightly/);

    // Wednesday's notes measure from Tuesday, the Nightly testers actually had.
    repository.merge(202, "Reconnect after the laptop wakes from sleep");
    const wednesday = plan(repository, tuesdayState, { stable: "0.21.2", day: 16 });
    assert.deepEqual(wednesday.state.nightlies[0].previous, {
      version: tuesday.version,
      commit: tuesdayEntry.commit,
    });
    assert.deepEqual(titles(wednesday.state.nightlies[0].notes.sinceNightly), [
      "#202 Reconnect after the laptop wakes from sleep",
    ]);
  } finally {
    repository.cleanup();
  }
});

test("notes include off-GitHub download links without platform status tables or rolling-release warnings", () => {
  const { repository, tuesday } = runReleaseCycle();
  try {
    const notes = renderNightlyNotes(recordAll(tuesday.state, tuesday.version, 15), {
      repository: "getpaseo/paseo",
    });
    assert.ok(
      notes.startsWith("Nightly builds are built directly from `main` and may be unstable.\n"),
    );
    assert.match(notes, /Desktop installers and the Android APK are in \*\*Assets\*\* below\./);
    assert.match(
      notes,
      /- \*\*iOS:\*\* \[TestFlight\]\(https:\/\/testflight\.apple\.com\/join\/Y5HpSQjJ\)/,
    );
    assert.match(notes, /- \*\*CLI:\*\* `npm install -g @getpaseo\/cli@nightly`/);
    assert.doesNotMatch(notes, /\| Platform \| Status \| Available since \|/);
    assert.doesNotMatch(notes, /paseo\.sh\/download/);
    assert.doesNotMatch(notes, /Source code archives below are not this Nightly/);
  } finally {
    repository.cleanup();
  }
});

test("a retry rebuilds only the platforms neither published nor staged on its draft", () => {
  const { repository, monday } = runReleaseCycle();
  try {
    let partial = recordAll(monday.state, monday.version, 14, ["npm"]);
    partial = recordStagedPlatform(partial, { version: monday.version, platform: "macos" }).state;
    partial = recordStagedPlatform(partial, { version: monday.version, platform: "android" }).state;
    partial = recordStagedPlatform(partial, {
      version: monday.version,
      platform: "gpui-macos",
    }).state;
    assert.deepEqual(retryNightly(partial, monday.version), {
      action: "build",
      version: monday.version,
      commit: monday.state.nightlies[0].commit,
      platforms: ["windows", "linux", "ios", "gpui-linux"],
    });
    const complete = markReleasePublished(partial, {
      version: monday.version,
      at: nightAt(14),
      platforms: ["macos", "windows", "linux", "npm", "android", "ios", "gpui-macos", "gpui-linux"],
    }).state;
    assert.equal(retryNightly(complete, monday.version).action, "skip");
  } finally {
    repository.cleanup();
  }
});

test("pruning keeps the newest 5 published Nightlies, cleans older drafts, and never touches Stable or Beta", () => {
  const releases = [
    { id: 1, tag_name: "v0.21.4", draft: false, prerelease: false },
    { id: 2, tag_name: "v0.21.5-beta.1", draft: false, prerelease: true },
    { id: 3, tag_name: "v0.21.5-nightly.20261202.1", draft: true, prerelease: true },
    { id: 4, tag_name: "v0.21.5-nightly.20261209.1", draft: true, prerelease: true },
  ];
  for (let day = 1; day <= 7; day += 1) {
    releases.push({
      id: 100 + day,
      tag_name: `v0.21.5-nightly.202612${String(day).padStart(2, "0")}.1`,
      draft: false,
      prerelease: true,
    });
  }

  // Exercise default retention limit without hardcoding keep: 5.
  const { publishedToDelete, draftsToDelete } = listPrunedNightlyReleases(releases, {
    newestPublishedVersion: "0.21.5-nightly.20261207.1",
  });
  assert.deepEqual(
    publishedToDelete.map((r) => r.tag_name),
    ["v0.21.5-nightly.20261202.1", "v0.21.5-nightly.20261201.1"],
  );
  assert.deepEqual(
    draftsToDelete.map((r) => r.tag_name),
    ["v0.21.5-nightly.20261202.1"],
  );
});

test("selectLatestStateRelease picks the newest Nightly release holding nightly.json and collects all existing tags", () => {
  const releases = [
    { id: 1, tag_name: "v0.21.4", draft: false, prerelease: false, assets: [] },
    {
      id: 2,
      tag_name: "v0.21.5-nightly.20261214.1",
      draft: false,
      prerelease: true,
      assets: [{ name: "nightly.json" }],
    },
    {
      id: 3,
      tag_name: "v0.21.5-nightly.20261215.1",
      draft: true,
      prerelease: true,
      html_url: "https://github.com/getpaseo/paseo/releases/tag/untagged-abc123",
      assets: [{ name: "nightly.json" }],
    },
    {
      id: 4,
      tag_name: "v0.21.5-nightly.20261215.2",
      draft: true,
      prerelease: true,
      html_url: "https://github.com/getpaseo/paseo/releases/tag/untagged-empty",
      assets: [],
    },
  ];
  const { stateRelease, existingTags } = selectLatestStateRelease(releases);
  assert.equal(stateRelease?.id, 3);
  assert.deepEqual(existingTags, [
    "v0.21.5-nightly.20261215.2",
    "v0.21.5-nightly.20261215.1",
    "v0.21.5-nightly.20261214.1",
  ]);
});

test("the command line plans, retries and renders from nightly.json with v<version> tags", () => {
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
    assert.equal(
      planOutput,
      `action=build\nversion=0.21.3-nightly.20261214.1\ntag=v0.21.3-nightly.20261214.1\ncommit=${source}\nplatforms=macos windows linux npm android ios gpui-macos gpui-linux\n`,
    );

    repository.merge(202, "Reconnect after the laptop wakes from sleep");
    assert.equal(
      run(["retry", "--state", statePath, "--version", "0.21.3-nightly.20261214.1"]),
      `action=build\nversion=0.21.3-nightly.20261214.1\ntag=v0.21.3-nightly.20261214.1\ncommit=${source}\nplatforms=macos windows linux npm android ios gpui-macos gpui-linux\n`,
    );
    assert.match(
      run([
        "notes",
        "--state",
        statePath,
        "--repository",
        "getpaseo/paseo",
        "--version",
        "0.21.3-nightly.20261214.1",
      ]),
      /Nightly builds are built directly from `main` and may be unstable\./,
    );

    const updated = markReleasePublished(parseNightlyState(readFileSync(statePath, "utf8")), {
      version: "0.21.3-nightly.20261214.1",
      platforms: ["macos", "windows", "linux"],
      at: new Date("2026-12-14T23:30:00.000Z"),
    });
    writeFileSync(statePath, serializeNightlyState(updated.state));

    assert.equal(
      run(["plan", "--state", statePath, "--source", source, "--stable-tag", "v0.21.2"]),
      `action=skip\nreason=main is still at ${source.slice(0, 12)}, published as 0.21.3-nightly.20261214.1.\ntarget_version=0.21.3-nightly.20261214.1\n`,
    );
    const notes = run(["notes", "--state", statePath, "--repository", "getpaseo/paseo"]);
    assert.match(notes, /<summary>All changes since Stable 0\.21\.2 \(1 pull request\)<\/summary>/);
    assert.match(notes, /- Move workspaces into a collapsible sidebar \(\[#201\]/);
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).nightlies.length, 1);
  } finally {
    repository.cleanup();
  }
});

test("Nightly release tags always use the v<version> convention", () => {
  assert.equal(nightlyReleaseTag("0.21.8-nightly.20261218.1"), "v0.21.8-nightly.20261218.1");
  assert.equal(isNightlyReleaseTag("v0.21.8-nightly.20261218.1"), true);
  assert.equal(isNightlyReleaseTag("0.21.8-nightly.20261218.1"), false);
});

test("reusable desktop lookup ignores an early failed retry and finds an older run with valid artifacts", () => {
  const version = "0.21.4-nightly.20261215.1";
  const runs = [
    // Newest retry failed early after main moved and uploaded zero artifacts.
    { databaseId: 202, displayTitle: `Desktop Nightly ${version}` },
    // Different Nightly version must be ignored.
    { databaseId: 201, displayTitle: "Desktop Nightly 0.21.4-nightly.20261214.1" },
    // Original run still has valid artifacts for 7 days.
    { databaseId: 100, displayTitle: `Desktop Nightly ${version}` },
  ];
  const artifactsByRun = new Map([
    [202, []],
    [
      100,
      [
        { name: "desktop-macos-arm64", expired: false },
        { name: "desktop-macos-x64", expired: false },
        { name: "desktop-windows", expired: false },
        { name: "desktop-linux", expired: false },
      ],
    ],
  ]);

  assert.equal(
    findReusableDesktopRun({
      version,
      platforms: ["windows", "npm"],
      listRuns: () => runs,
      listRunArtifacts: (runId) => artifactsByRun.get(runId) ?? [],
    }),
    100,
  );

  // macOS requires both arm64 and x64 artifacts to be present and non-expired.
  artifactsByRun.set(100, [
    { name: "desktop-macos-arm64", expired: false },
    { name: "desktop-macos-x64", expired: true },
  ]);
  assert.equal(
    findReusableDesktopRun({
      version,
      platforms: ["macos"],
      listRuns: () => runs,
      listRunArtifacts: (runId) => artifactsByRun.get(runId) ?? [],
    }),
    null,
  );

  // Platform-to-artifact map covers all three desktop platforms.
  assert.deepEqual(Object.keys(DESKTOP_PLATFORM_ARTIFACTS).sort(), ["linux", "macos", "windows"]);
});

test("plan without --source resolves origin main head instead of the runner's older checkout", () => {
  const sim = mkdtempSync(path.join(tmpdir(), "paseo-nightly-main-head-"));
  const git = (cwd, ...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Nightly Test", "-c", "user.email=nightly@example.com", ...args],
      { cwd, encoding: "utf8" },
    ).trim();
  try {
    const origin = path.join(sim, "origin.git");
    const maintainer = path.join(sim, "maintainer");
    const runner = path.join(sim, "runner");
    git(sim, "init", "--quiet", "--bare", "--initial-branch=main", origin);
    git(sim, "clone", "--quiet", origin, maintainer);
    git(maintainer, "commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "Release v0.21.3");
    git(maintainer, "tag", "--no-sign", "v0.21.3");
    git(
      maintainer,
      "commit",
      "--quiet",
      "--allow-empty",
      "--no-gpg-sign",
      "-m",
      "Add a tab (#301)",
    );
    git(maintainer, "push", "--quiet", "origin", "main", "--tags");
    git(sim, "clone", "--quiet", origin, runner);

    // Lands while the scheduled run waits in GitHub's queue.
    git(
      maintainer,
      "commit",
      "--quiet",
      "--allow-empty",
      "--no-gpg-sign",
      "-m",
      "Fix a crash (#302)",
    );
    git(maintainer, "push", "--quiet", "origin", "main");
    const mainHead = git(maintainer, "rev-parse", "HEAD");

    const statePath = path.join(runner, "nightly.json");
    writeFileSync(statePath, "");
    const planOutput = execFileSync(
      "node",
      [scriptPath, "plan", "--state", statePath, "--stable-tag", "v0.21.3"],
      { cwd: runner, encoding: "utf8" },
    );
    assert.match(planOutput, new RegExp(`^commit=${mainHead}$`, "m"));
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.ok(state.nightlies[0].notes.sinceStable.some((pr) => pr.number === 302));
  } finally {
    rmSync(sim, { recursive: true, force: true });
  }
});

test("plan and retry include Android and iOS by default", () => {
  const repository = createRepository();
  try {
    repository.commit("Initial commit");
    repository.cutStable("0.21.3", { baseTag: "main" });
    repository.merge(401, "Enable mobile Nightlies by default");

    const planned = planNightly({
      state: emptyNightlyState(),
      git: repository.git,
      source: repository.head(),
      stable: { version: "0.21.3", tag: "v0.21.3" },
      now: nightAt(14),
    });
    assert.deepEqual(planned.platforms, [
      "macos",
      "windows",
      "linux",
      "npm",
      "android",
      "ios",
      "gpui-macos",
      "gpui-linux",
    ]);

    const desktopDone = recordAll(planned.state, planned.version, 14, [
      "macos",
      "windows",
      "linux",
      "npm",
    ]);
    assert.deepEqual(retryNightly(desktopDone, planned.version), {
      action: "build",
      version: planned.version,
      commit: repository.head(),
      platforms: ["android", "ios", "gpui-macos", "gpui-linux"],
    });
  } finally {
    repository.cleanup();
  }
});

test("pendingPlatforms.ios counts as zero exposure until backfilled or approved", () => {
  const repository = createRepository();
  try {
    repository.commit("Initial commit");
    repository.cutStable("0.21.3", { baseTag: "main" });
    repository.merge(501, "Support mobile TestFlight Nightlies");

    const planned = planNightly({
      state: emptyNightlyState(),
      git: repository.git,
      source: repository.head(),
      stable: { version: "0.21.3", tag: "v0.21.3" },
      now: nightAt(14),
    });

    const pendingState = recordPendingPlatform(planned.state, {
      version: planned.version,
      platform: "ios",
      details: {
        appVersion: "0.999.0",
        buildNumber: "2026121401",
        submittedAt: "2026-12-14T23:15:00.000Z",
      },
    }).state;

    // Zero exposure everywhere: not published, no platformHead, no firstAvailability, still eligible on retry.
    assert.equal(platformHead(pendingState, "ios"), null);
    assert.equal(
      renderNightlyNotes(pendingState, { repository: "getpaseo/paseo" }),
      "No Nightly has been published yet.",
    );
    assert.ok(retryNightly(pendingState, planned.version).platforms.includes("ios"));

    // When check_review later reports build 2026121401 approved, backfill promotes it and clears pendingPlatforms.
    const publishedState = markReleasePublished(pendingState, {
      version: planned.version,
      platforms: ["macos", "windows", "linux"],
      at: new Date("2026-12-15T05:00:00.000Z"),
    }).state;
    const backfilled = backfillApprovedIosBuilds(publishedState, {
      approvedBuilds: ["2026121401"],
      at: new Date("2026-12-15T05:10:00.000Z"),
    });
    assert.deepEqual(backfilled.backfilledVersions, [planned.version]);
    const entry = backfilled.state.nightlies[0];
    assert.deepEqual(entry.platforms.ios, {
      availableAt: "2026-12-15T05:10:00.000Z",
      appVersion: "0.999.0",
      buildNumber: "2026121401",
    });
    assert.equal(entry.pendingPlatforms, undefined);
    assert.equal(platformHead(backfilled.state, "ios").version, planned.version);
    const notes = renderNightlyNotes(backfilled.state, { repository: "getpaseo/paseo" });
    assert.match(notes, /TestFlight/);
    assert.doesNotMatch(notes, /Pending review/);
  } finally {
    repository.cleanup();
  }
});

test("renderTestFlightChangelog starts with Nightly version and short sha and caps at 4,000 chars", () => {
  const { repository, tuesday, tuesdayState } = runReleaseCycle();
  try {
    const entry = tuesdayState.nightlies[0];
    const shortSha = entry.commit.slice(0, 7);
    const changelog = renderTestFlightChangelog(tuesdayState, { version: tuesday.version });
    assert.ok(changelog.startsWith(`Nightly ${tuesday.version} (${shortSha})\n`));
    assert.match(changelog, /Since last Nightly \(0\.21\.3-nightly\.20261214\.1\):/);
    assert.match(changelog, /- Reconnect after the laptop wakes from sleep \(#202\)/);
    assert.match(changelog, /Since Stable \(0\.21\.2\):/);

    const capped = renderTestFlightChangelog(tuesdayState, {
      version: tuesday.version,
      maxLength: 80,
    });
    assert.ok(capped.length <= 80);
    assert.ok(capped.endsWith("..."));
    assert.ok(capped.startsWith(`Nightly ${tuesday.version} (${shortSha})`));
  } finally {
    repository.cleanup();
  }
});

test("parseEasIosWorkflowResult handles available, pending_review, skipped_pending_review, and failed runs", () => {
  const available = parseEasIosWorkflowResult(
    JSON.stringify({
      jobs: [
        {
          key: "check_review",
          outputs: {
            result_json: JSON.stringify({
              status: "ready",
              should_build: true,
              approved_builds: ["2026121301"],
            }),
          },
        },
        {
          key: "verify_beta_state",
          outputs: {
            result_json: JSON.stringify({
              status: "available",
              app_version: "0.999.0",
              build_number: "2026121401",
              approved_builds: ["2026121401", "2026121301"],
            }),
          },
        },
      ],
    }),
  );
  assert.deepEqual(available, {
    status: "available",
    appVersion: "0.999.0",
    buildNumber: "2026121401",
    approvedBuilds: ["2026121301", "2026121401"],
  });

  const skipped = parseEasIosWorkflowResult(
    JSON.stringify({
      jobs: [
        {
          key: "check_review",
          outputs: {
            result_json: JSON.stringify({
              status: "skipped_pending_review",
              app_version: "0.999.0",
              should_build: false,
              approved_builds: ["2026121301"],
            }),
          },
        },
      ],
    }),
  );
  assert.deepEqual(skipped, {
    status: "skipped_pending_review",
    appVersion: "0.999.0",
    approvedBuilds: ["2026121301"],
  });

  // Even if build_ios failed, backfill builds from check_review are preserved.
  const failedAfterCheck = parseEasIosWorkflowResult(
    JSON.stringify({
      jobs: [
        {
          key: "check_review",
          status: "SUCCESS",
          outputs: {
            result_json: JSON.stringify({
              status: "ready",
              should_build: true,
              approved_builds: ["2026121301"],
            }),
          },
        },
        {
          key: "build_ios",
          status: "FAILURE",
        },
      ],
    }),
  );
  assert.deepEqual(failedAfterCheck, {
    status: "failed",
    approvedBuilds: ["2026121301"],
  });

  // Retrying an already-approved build reuses it directly from check_review without rebuilding.
  const reusedOnRetry = parseEasIosWorkflowResult(
    JSON.stringify({
      jobs: [
        {
          key: "check_review",
          status: "SUCCESS",
          outputs: {
            result_json: JSON.stringify({
              status: "available",
              app_version: "0.999.0",
              build_number: "2026121401",
              should_build: false,
              approved_builds: ["2026121401"],
            }),
          },
        },
      ],
    }),
  );
  assert.deepEqual(reusedOnRetry, {
    status: "available",
    appVersion: "0.999.0",
    buildNumber: "2026121401",
    approvedBuilds: ["2026121401"],
  });

  // Quiet-day check_only run succeeds with status "checked" and carries approvedBuilds for backfill.
  const checkOnly = parseEasIosWorkflowResult(
    JSON.stringify({
      jobs: [
        {
          key: "check_review",
          status: "SUCCESS",
          outputs: {
            result_json: JSON.stringify({
              status: "ready",
              app_version: "0.999.0",
              should_build: true,
              approved_builds: ["2026121401"],
            }),
          },
        },
        {
          key: "build_ios",
          status: "SKIPPED",
        },
      ],
    }),
  );
  assert.deepEqual(checkOnly, {
    status: "checked",
    appVersion: "0.999.0",
    approvedBuilds: ["2026121401"],
  });

  // Resuming an existing ASC build succeeds through distribute_existing_ios + verify_beta_state.
  const resumedExisting = parseEasIosWorkflowResult(
    JSON.stringify({
      jobs: [
        {
          key: "check_review",
          status: "SUCCESS",
          outputs: {
            result_json: JSON.stringify({
              status: "ready_to_distribute",
              app_version: "0.999.0",
              build_number: "2026121702",
              should_build: false,
              approved_builds: ["2026121601"],
            }),
          },
        },
        { key: "build_ios", status: "SKIPPED" },
        { key: "distribute_ios", status: "SKIPPED" },
        { key: "distribute_existing_ios", status: "SUCCESS" },
        {
          key: "verify_beta_state",
          status: "SUCCESS",
          outputs: {
            result_json: JSON.stringify({
              status: "pending_review",
              app_version: "0.999.0",
              build_number: "2026121702",
              approved_builds: ["2026121601"],
            }),
          },
        },
      ],
    }),
  );
  assert.deepEqual(resumedExisting, {
    status: "pending_review",
    appVersion: "0.999.0",
    buildNumber: "2026121702",
    approvedBuilds: ["2026121601"],
  });

  // If distribute_existing_ios fails, status must be "failed" (never misclassified as skipped_pending_review).
  const failedExisting = parseEasIosWorkflowResult(
    JSON.stringify({
      jobs: [
        {
          key: "check_review",
          status: "SUCCESS",
          outputs: {
            result_json: JSON.stringify({
              status: "ready_to_distribute",
              app_version: "0.999.0",
              build_number: "2026121702",
              should_build: false,
              approved_builds: ["2026121601"],
            }),
          },
        },
        { key: "build_ios", status: "SKIPPED" },
        { key: "distribute_ios", status: "SKIPPED" },
        { key: "distribute_existing_ios", status: "FAILURE" },
        { key: "verify_beta_state", status: "SKIPPED" },
      ],
    }),
  );
  assert.deepEqual(failedExisting, {
    status: "failed",
    approvedBuilds: ["2026121601"],
  });

  // check_only on ready_to_distribute reports "checked" with backfill builds.
  const checkOnlyExisting = parseEasIosWorkflowResult(
    JSON.stringify({
      jobs: [
        {
          key: "check_review",
          status: "SUCCESS",
          outputs: {
            result_json: JSON.stringify({
              status: "ready_to_distribute",
              app_version: "0.999.0",
              build_number: "2026121702",
              should_build: false,
              approved_builds: ["2026121601"],
            }),
          },
        },
        { key: "distribute_existing_ios", status: "SKIPPED" },
      ],
    }),
  );
  assert.deepEqual(checkOnlyExisting, {
    status: "checked",
    appVersion: "0.999.0",
    approvedBuilds: ["2026121601"],
  });
});

test("plan CLI signals has_pending_ios=true on unchanged main when a prior Nightly awaits iOS approval", () => {
  const repository = createRepository();
  const statePath = path.join(repository.directory, "nightly.json");
  const run = (args) =>
    execFileSync("node", [scriptPath, ...args], { cwd: repository.directory, encoding: "utf8" });
  try {
    repository.commit("Initial commit");
    repository.cutStable("0.21.3", { baseTag: "main" });
    repository.merge(601, "Add mobile Nightly");
    writeFileSync(statePath, "");

    const source = repository.head();
    run([
      "plan",
      "--state",
      statePath,
      "--source",
      source,
      "--stable-tag",
      "v0.21.3",
      "--now",
      "2026-12-14T23:00:00.000Z",
      "--include-mobile",
      "true",
    ]);

    let state = parseNightlyState(readFileSync(statePath, "utf8"));
    state = markReleasePublished(state, {
      version: "0.21.4-nightly.20261214.1",
      platforms: ["macos", "windows", "linux"],
      at: new Date("2026-12-14T23:30:00.000Z"),
    }).state;
    state = recordPendingPlatform(state, {
      version: "0.21.4-nightly.20261214.1",
      platform: "ios",
      details: {
        appVersion: "0.999.0",
        buildNumber: "2026121401",
        submittedAt: "2026-12-14T23:30:00.000Z",
      },
    }).state;
    writeFileSync(statePath, serializeNightlyState(state));

    const skipOutput = run([
      "plan",
      "--state",
      statePath,
      "--source",
      source,
      "--stable-tag",
      "v0.21.3",
    ]);
    assert.match(skipOutput, /^action=skip$/m);
    assert.match(skipOutput, /^target_version=0\.21\.4-nightly\.20261214\.1$/m);
    assert.match(skipOutput, /^has_pending_ios=true$/m);
  } finally {
    repository.cleanup();
  }
});

test("reusable Android run lookup finds valid android-nightly-apk artifacts", () => {
  const version = "0.21.4-nightly.20261215.1";
  const runs = [
    { databaseId: 302, displayTitle: `Android Nightly ${version}` },
    { databaseId: 301, displayTitle: `Android Nightly ${version}` },
  ];
  const artifactsByRun = new Map([
    [302, []],
    [301, [{ name: "android-nightly-apk", expired: false }]],
  ]);

  assert.deepEqual(ANDROID_PLATFORM_ARTIFACTS, { android: ["android-nightly-apk"] });
  assert.equal(
    findReusableAndroidRun({
      version,
      listRuns: () => runs,
      listRunArtifacts: (runId) => artifactsByRun.get(runId) ?? [],
    }),
    301,
  );
});

test("notes include the GPUI preview section only when GPUI builds are attached", () => {
  const { repository, tuesday } = runReleaseCycle();
  try {
    const withoutGpui = recordAll(tuesday.state, tuesday.version, 15, [
      "macos",
      "windows",
      "linux",
      "npm",
    ]);
    const notesWithoutGpui = renderNightlyNotes(withoutGpui, { repository: "getpaseo/paseo" });
    assert.doesNotMatch(notesWithoutGpui, /Experimental native desktop preview \(GPUI\)/);
    assert.doesNotMatch(notesWithoutGpui, /Paseo-GPUI-NATIVE-EXPERIMENTAL/);

    const macosOnly = recordAll(tuesday.state, tuesday.version, 15, [
      "macos",
      "windows",
      "linux",
      "npm",
      "gpui-macos",
    ]);
    const notesMacosOnly = renderNightlyNotes(macosOnly, { repository: "getpaseo/paseo" });
    assert.match(notesMacosOnly, /testers on macOS 15\+ \(Apple Silicon\)\./);
    assert.doesNotMatch(notesMacosOnly, /Linux x64 \(Vulkan\)/);

    const withGpui = recordAll(tuesday.state, tuesday.version, 15, [
      "macos",
      "windows",
      "linux",
      "npm",
      "gpui-macos",
      "gpui-linux",
    ]);
    const snapshotBefore = serializeNightlyState(withGpui);
    const notes = renderNightlyNotes(withGpui, { repository: "getpaseo/paseo" });

    assert.equal(serializeNightlyState(withGpui), snapshotBefore);
    const downloadsHeading = notes.indexOf("## Downloads");
    const gpuiHeading = notes.indexOf("### Experimental native desktop preview (GPUI)");
    const changesHeading = notes.indexOf("## Changes");

    assert.ok(downloadsHeading !== -1);
    assert.ok(gpuiHeading > downloadsHeading);
    assert.ok(changesHeading > gpuiHeading);
    assert.match(
      notes,
      /The `Paseo-GPUI-NATIVE-EXPERIMENTAL` files in \*\*Assets\*\* are an early native preview for testers on macOS 15\+ \(Apple Silicon\) and Linux x64 \(Vulkan\)\./,
    );

    // Re-rendering never duplicates the preview section.
    const rerendered = renderNightlyNotes(parseNightlyState(snapshotBefore), {
      repository: "getpaseo/paseo",
    });
    assert.equal(rerendered, notes);
    assert.equal(rerendered.split("### Experimental native desktop preview (GPUI)").length - 1, 1);
  } finally {
    repository.cleanup();
  }
});

test("notes omit iOS review status even when the first-ever iOS Nightly submission is pending", () => {
  const repository = createRepository();
  try {
    repository.commit("Initial commit");
    repository.cutStable("0.21.3", { baseTag: "main" });
    repository.merge(701, "Submit first iOS Nightly");

    const planned = planNightly({
      state: emptyNightlyState(),
      git: repository.git,
      source: repository.head(),
      stable: { version: "0.21.3", tag: "v0.21.3" },
      now: nightAt(14),
    });
    const withPendingIos = recordPendingPlatform(
      markReleasePublished(planned.state, {
        version: planned.version,
        platforms: ["macos", "windows", "linux"],
        at: nightAt(14),
      }).state,
      {
        version: planned.version,
        platform: "ios",
        details: {
          appVersion: "0.999.0",
          buildNumber: "2026121401",
          submittedAt: "2026-12-14T23:15:00.000Z",
        },
      },
    ).state;

    const notes = renderNightlyNotes(withPendingIos, { repository: "getpaseo/paseo" });
    assert.doesNotMatch(notes, /Pending review/);
    assert.match(notes, /TestFlight/);
  } finally {
    repository.cleanup();
  }
});

test("reconcileDraftReleases clears publishedAt on drafts and retryNightly rejects pruned releases", () => {
  const repository = createRepository();
  try {
    repository.commit("Initial commit");
    repository.cutStable("0.21.3", { baseTag: "main" });
    repository.merge(702, "Add feature");

    const planned = planNightly({
      state: emptyNightlyState(),
      git: repository.git,
      source: repository.head(),
      stable: { version: "0.21.3", tag: "v0.21.3" },
      now: nightAt(14),
    });
    const stalePublishedDraft = markReleasePublished(
      recordAvailability(planned.state, {
        version: planned.version,
        platform: "npm",
        at: nightAt(14),
      }).state,
      {
        version: planned.version,
        platforms: ["macos", "windows", "linux"],
        at: nightAt(14),
      },
    ).state;

    const reconciled = reconcileDraftReleases(stalePublishedDraft, [
      { tag_name: nightlyReleaseTag(planned.version), draft: true },
    ]);
    assert.equal(reconciled.nightlies[0].publishedAt, null);
    assert.equal(reconciled.nightlies[0].platforms.macos, undefined);
    assert.equal(reconciled.nightlies[0].platforms.windows, undefined);
    assert.equal(reconciled.nightlies[0].platforms.linux, undefined);
    assert.deepEqual(reconciled.nightlies[0].stagedPlatforms, ["macos", "windows", "linux"]);
    assert.ok(reconciled.nightlies[0].platforms.npm);
    assert.equal(platformHead(reconciled, "linux"), null);

    // Retrying a published release whose GitHub release was pruned throws instead of stalling.
    assert.throws(
      () =>
        retryNightly(stalePublishedDraft, planned.version, {
          existingReleaseTags: new Set(),
        }),
      /has already been pruned/,
    );
  } finally {
    repository.cleanup();
  }
});

test("find-release and find-state-release CLIs locate drafts and published releases cleanly", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-cli-"));
  const releasesFile = path.join(dir, "releases.json");
  try {
    const releases = [
      {
        id: 10,
        tag_name: "v0.21.5-nightly.20261215.1",
        draft: true,
        prerelease: true,
        html_url: "https://github.com/getpaseo/paseo/releases/tag/untagged-abc123",
        assets: [{ name: "nightly.json" }],
      },
      {
        id: 9,
        tag_name: "v0.21.5-nightly.20261214.1",
        draft: false,
        prerelease: true,
        html_url: "https://github.com/getpaseo/paseo/releases/tag/v0.21.5-nightly.20261214.1",
        assets: [{ name: "nightly.json" }],
      },
    ];
    writeFileSync(releasesFile, JSON.stringify(releases));

    assert.equal(findReleaseByTag(releases, "v0.21.5-nightly.20261215.1")?.id, 10);
    const foundDraft = execFileSync(
      "node",
      [
        scriptPath,
        "find-release",
        "--releases-file",
        releasesFile,
        "--tag",
        "v0.21.5-nightly.20261215.1",
      ],
      { encoding: "utf8" },
    ).trim();
    assert.equal(foundDraft, "untagged-abc123");

    const foundPublished = execFileSync(
      "node",
      [
        scriptPath,
        "find-release",
        "--releases-file",
        releasesFile,
        "--tag",
        "v0.21.5-nightly.20261214.1",
      ],
      { encoding: "utf8" },
    ).trim();
    assert.equal(foundPublished, "v0.21.5-nightly.20261214.1");

    const stateOut = execFileSync(
      "node",
      [scriptPath, "find-state-release", "--releases-file", releasesFile],
      { encoding: "utf8" },
    );
    assert.match(stateOut, /^lookup=untagged-abc123$/m);
    assert.match(stateOut, /^draft_tags=v0\.21\.5-nightly\.20261215\.1$/m);

    // A starter nightly.json placeholder on a newer draft is ignored for state reading
    // while keeping the draft tag in existingTags for version allocation.
    const starterSelection = selectLatestStateRelease([
      {
        id: 11,
        tag_name: "v0.21.5-nightly.20261216.1",
        draft: true,
        prerelease: true,
        assets: [{ name: "nightly.json", state: "starter" }],
      },
      releases[1],
    ]);
    assert.equal(starterSelection.stateRelease?.tag_name, "v0.21.5-nightly.20261214.1");
    assert.deepEqual(starterSelection.existingTags, [
      "v0.21.5-nightly.20261216.1",
      "v0.21.5-nightly.20261214.1",
    ]);

    // A published Nightly with only a starter nightly.json refuses silent fallback
    // to an older snapshot so release history cannot be dropped.
    assert.throws(
      () =>
        selectLatestStateRelease([
          {
            id: 12,
            tag_name: "v0.21.5-nightly.20261216.1",
            draft: false,
            prerelease: true,
            assets: [{ name: "nightly.json", state: "starter" }],
          },
          releases[1],
        ]),
      /missing a completed nightly\.json/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
