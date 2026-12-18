// Replays the GitHub events a Nightly produces through every GitHub Actions and
// EAS workflow trigger, and checks the same filters still start a Stable
// release. Workflows are parsed with Ruby's Psych, so CI runs this without
// `npm ci`, next to the other release contract tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { NIGHTLY_RELEASE_TAG } from "./nightly-release.mjs";

const repoRoot = new URL("../", import.meta.url);
const WORKFLOW_DIRECTORIES = [".github/workflows", "packages/app/.eas/workflows"];

function loadWorkflows() {
  const paths = WORKFLOW_DIRECTORIES.flatMap((directory) =>
    readdirSync(new URL(directory, repoRoot))
      .filter((name) => name.endsWith(".yml"))
      .map((name) => `${directory}/${name}`),
  );
  const parsed = JSON.parse(
    execFileSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        "puts JSON.generate(ARGV.to_h { |path| [path, YAML.safe_load_file(path, aliases: true)] })",
        ...paths,
      ],
      { cwd: repoRoot, encoding: "utf8" },
    ),
  );
  return new Map(Object.entries(parsed));
}

const workflows = loadWorkflows();

function triggersOf(workflow) {
  // Psych reads the bare `on` key as the boolean true.
  const triggers = workflow.on ?? workflow.true;
  if (typeof triggers === "string") {
    return { [triggers]: null };
  }
  if (Array.isArray(triggers)) {
    return Object.fromEntries(triggers.map((name) => [name, null]));
  }
  return triggers;
}

function globToRegExp(pattern) {
  const source = pattern
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*"),
    )
    .join(".*");
  return new RegExp(`^${source}$`);
}

// GitHub filter semantics: patterns apply in order and the last match wins.
function matchesFilter(patterns, value) {
  let matched = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    if (globToRegExp(negated ? pattern.slice(1) : pattern).test(value)) {
      matched = !negated;
    }
  }
  return matched;
}

function startsWorkflow(workflow, event) {
  const triggers = triggersOf(workflow);
  if (!(event.name in triggers)) {
    return false;
  }
  const filter = triggers[event.name] ?? {};
  if (event.name === "push") {
    if (filter.tags || filter["tags-ignore"]) {
      return filter.tags
        ? matchesFilter(filter.tags, event.tag)
        : !matchesFilter(filter["tags-ignore"], event.tag);
    }
    // A push filter that names only branches never starts on a tag push.
    // Path filters are not evaluated for tag pushes.
    return !(filter.branches || filter["branches-ignore"]);
  }
  if (event.name === "release") {
    return !filter.types || filter.types.includes(event.action);
  }
  if (event.name === "workflow_dispatch") {
    return event.workflow === undefined;
  }
  return true;
}

function startedWorkflows(event) {
  return [...workflows]
    .filter(([path, workflow]) => {
      if (event.name === "workflow_dispatch") {
        return path.endsWith(`/${event.workflow}`) && "workflow_dispatch" in triggersOf(workflow);
      }
      return startsWorkflow(workflow, event);
    })
    .map(([path]) => path)
    .sort();
}

// Evaluates a workflow job's `if:` expression. Missing context reads as undefined,
// like GitHub's null, and upstream job results read from `needs`.
function evaluateJobIf(expression, context) {
  const source = expression
    .trim()
    .replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1")
    .replace(/\bneeds\.([\w-]+)/g, 'needs["$1"]')
    .replace(/([\w\]])\.(?=[A-Za-z_])/g, "$1?.");
  return runInNewContext(source, {
    always: () => true,
    cancelled: () => false,
    startsWith: (value, prefix) => String(value ?? "").startsWith(prefix),
    contains: (value, search) => String(value ?? "").includes(search),
    needs: {},
    vars: {},
    inputs: {},
    ...context,
  });
}

function runningJobs(path, context) {
  const workflow = workflows.get(path);
  return Object.entries(workflow.jobs)
    .filter(([, job]) => job.if === undefined || evaluateJobIf(String(job.if), context))
    .map(([name]) => name);
}

const NIGHTLY_VERSION = "0.21.4-nightly.20261214.1";
const PRODUCTION_PUBLISHERS = [
  ".github/workflows/android-apk-release.yml",
  ".github/workflows/deploy-app.yml",
  ".github/workflows/deploy-website.yml",
  ".github/workflows/desktop-release.yml",
  ".github/workflows/docker.yml",
  ".github/workflows/npm-release.yml",
  ".github/workflows/release-notes-sync.yml",
  "packages/app/.eas/workflows/release-mobile.yml",
];

test("the rolling Nightly tag starts no release workflow", () => {
  assert.doesNotMatch(NIGHTLY_RELEASE_TAG, /^v/);
  assert.deepEqual(startedWorkflows({ name: "push", tag: NIGHTLY_RELEASE_TAG }), []);
});

test("publishing or editing the rolling prerelease deploys nothing", () => {
  const release = { tag_name: NIGHTLY_RELEASE_TAG, prerelease: true, draft: false };
  for (const action of ["created", "published", "prereleased", "edited", "released"]) {
    const started = startedWorkflows({ name: "release", action });
    for (const path of started) {
      const jobs = runningJobs(path, {
        github: { event_name: "release", event: { action, release } },
      });
      assert.deepEqual(jobs, [], `${path} runs ${jobs} on a ${action} Nightly prerelease`);
    }
  }
});

test("only the Nightly workflow runs on a schedule, and it stays off until enabled", () => {
  assert.deepEqual(startedWorkflows({ name: "schedule" }), [".github/workflows/nightly.yml"]);
  assert.deepEqual(triggersOf(workflows.get(".github/workflows/nightly.yml")).schedule, [
    { cron: "0 22 * * *" },
  ]);
  const github = { event_name: "schedule", ref: "refs/heads/main" };
  assert.deepEqual(
    runningJobs(".github/workflows/nightly.yml", { github }).includes("plan"),
    false,
  );
  assert.ok(
    runningJobs(".github/workflows/nightly.yml", {
      github,
      vars: { NIGHTLY_PUBLISH: "true" },
    }).includes("plan"),
  );
  assert.deepEqual(
    runningJobs(".github/workflows/nightly.yml", {
      github: { event_name: "workflow_dispatch", ref: "refs/heads/feature" },
    }).includes("plan"),
    false,
    "a dispatch from another branch never plans a Nightly",
  );
});

test("Nightly runs desktop, npm, and mobile lanes by default when publishing and skips on dry_run", () => {
  const github = { event_name: "workflow_dispatch", ref: "refs/heads/main" };
  const jobsFor = (platforms, publish = "true") =>
    runningJobs(".github/workflows/nightly.yml", {
      github,
      needs: { plan: { outputs: { action: "build", publish, platforms } } },
    }).filter((job) => ["desktop", "npm", "android", "ios", "publish"].includes(job));

  assert.deepEqual(jobsFor("macos windows linux npm android ios"), [
    "desktop",
    "npm",
    "android",
    "ios",
    "publish",
  ]);
  assert.deepEqual(jobsFor("macos windows linux npm"), ["desktop", "npm", "publish"]);
  assert.deepEqual(jobsFor("windows"), ["desktop", "publish"]);
  assert.deepEqual(jobsFor("npm"), ["npm", "publish"]);
  assert.deepEqual(jobsFor("android"), ["android", "publish"]);
  assert.deepEqual(jobsFor("ios"), ["ios", "publish"]);
  // dry_run sets publish=false, skipping every build and publish job.
  assert.deepEqual(jobsFor("macos windows linux npm android ios", "false"), []);

  // Quiet day (action=skip) still runs iOS approval check + publish when a pending iOS build exists.
  const skipJobs = (hasPendingIos, publish = "true") =>
    runningJobs(".github/workflows/nightly.yml", {
      github,
      needs: {
        plan: {
          outputs: {
            action: "skip",
            publish,
            platforms: "",
            ...(hasPendingIos ? { has_pending_ios: "true" } : {}),
          },
        },
      },
    }).filter((job) => job !== "plan");
  assert.deepEqual(skipJobs(false), []);
  assert.deepEqual(skipJobs(true), ["ios", "publish"]);
  assert.deepEqual(skipJobs(true, "false"), []);
});

test("the Nightly workflow publishes only to the rolling release and dispatches only builds", () => {
  const source = readFileSync(new URL(".github/workflows/nightly.yml", repoRoot), "utf8");
  assert.doesNotMatch(source, /git (push|tag)\b/);
  for (const [command] of source.matchAll(/gh release [a-z-]+ [^\n]*/g)) {
    assert.match(
      command,
      /^gh release (create|upload|download|edit|view|delete-asset) "\$NIGHTLY_TAG"/,
    );
  }
  assert.match(source, /node scripts\/nightly-publish\.mjs[\s\S]*--tag "\$NIGHTLY_TAG"/);
  const dispatched = [...source.matchAll(/run-workflow-and-wait\.sh ([\w.-]+)/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(dispatched.sort(), [
    "android-apk-release.yml",
    "desktop-release.yml",
    "npm-release.yml",
  ]);
  assert.match(source, /^  NIGHTLY_TAG: 0\.0\.0-nightly$/m);
  assert.ok(source.includes(`NIGHTLY_TAG: ${NIGHTLY_RELEASE_TAG}`));
  assert.doesNotMatch(source, /NIGHTLY_MOBILE_PUBLISH|include_mobile/);
  // ios job installs node_modules before invoking `eas workflow:run` (which loads app.config.js locally).
  const iosJobSource = source.slice(source.indexOf("\n  ios:\n"), source.indexOf("\n  publish:\n"));
  assert.match(iosJobSource, /scripts\/npm-retry\.mjs ci --ignore-scripts/);
  assert.ok(
    iosJobSource.indexOf("scripts/npm-retry.mjs ci --ignore-scripts") <
      iosJobSource.indexOf("npx eas workflow:run"),
  );
});

test("nightly-ios.yml is workflow_dispatch-only and distributes to the Paseo Beta TestFlight group", () => {
  const path = "packages/app/.eas/workflows/nightly-ios.yml";
  const workflow = workflows.get(path);
  assert.deepEqual(Object.keys(triggersOf(workflow)), ["workflow_dispatch"]);
  assert.deepEqual(workflow.jobs.distribute_ios.params.external_groups, ["Paseo Beta"]);
  for (const tag of ["v0.21.4", "v0.21.4-beta.1", `v${NIGHTLY_VERSION}`, NIGHTLY_RELEASE_TAG]) {
    assert.ok(!startedWorkflows({ name: "push", tag }).includes(path), tag);
  }
  assert.deepEqual(startedWorkflows({ name: "workflow_dispatch", workflow: "nightly-ios.yml" }), [
    path,
  ]);
});

test("a Nightly Android APK dispatch skips ensure-release and builds only the APK artifact", () => {
  const path = ".github/workflows/android-apk-release.yml";
  const inputs = {
    tag: NIGHTLY_RELEASE_TAG,
    checkout_ref: "0123456789abcdef0123456789abcdef01234567",
    nightly_version: NIGHTLY_VERSION,
  };
  const github = {
    event_name: "workflow_dispatch",
    ref: "refs/heads/main",
    ref_name: "main",
    event: { inputs },
  };
  const needs = { "ensure-release": { result: "skipped" } };
  assert.deepEqual(
    startedWorkflows({ name: "workflow_dispatch", workflow: "android-apk-release.yml" }),
    [path],
  );
  assert.deepEqual(runningJobs(path, { github, inputs, needs }), ["publish-android-apk"]);

  // Tag-triggered Stable Android APK still runs both ensure-release and publish-android-apk.
  const stableGithub = {
    event_name: "push",
    ref: "refs/tags/v0.21.4",
    ref_name: "v0.21.4",
    event: {},
  };
  assert.deepEqual(
    runningJobs(path, {
      github: stableGithub,
      needs: { "ensure-release": { result: "success" } },
    }),
    ["ensure-release", "publish-android-apk"],
  );
});

test("a Nightly desktop dispatch builds every platform without creating or finalizing a release", () => {
  const path = ".github/workflows/desktop-release.yml";
  const inputs = {
    tag: NIGHTLY_RELEASE_TAG,
    checkout_ref: "0123456789abcdef0123456789abcdef01234567",
    publish: "false",
    platform: "all",
    rollout_hours: "18",
    nightly_version: NIGHTLY_VERSION,
  };
  const github = {
    event_name: "workflow_dispatch",
    ref: "refs/heads/main",
    ref_name: "main",
    event: { inputs },
  };
  const needs = { "create-release": { result: "skipped" } };
  assert.deepEqual(
    startedWorkflows({ name: "workflow_dispatch", workflow: "desktop-release.yml" }),
    [path],
  );
  assert.deepEqual(runningJobs(path, { github, inputs, needs }), [
    "publish-macos",
    "publish-linux",
    "publish-windows",
  ]);
  // Dispatching with publish=true still never creates or finalizes a GitHub release for a Nightly.
  const publishInputs = { ...inputs, publish: "true" };
  const publishGithub = { ...github, event: { inputs: publishInputs } };
  assert.deepEqual(
    runningJobs(path, { github: publishGithub, inputs: publishInputs, needs }).filter(
      (job) => job === "create-release" || job === "finalize-rollout",
    ),
    [],
  );
});

test("a Nightly npm dispatch runs the publish job", () => {
  const path = ".github/workflows/npm-release.yml";
  const inputs = {
    nightly_version: NIGHTLY_VERSION,
    nightly_commit: "0123456789abcdef0123456789abcdef01234567",
    package: "@getpaseo/highlight",
    dry_run: false,
  };
  const github = { event_name: "workflow_dispatch", ref: "refs/heads/main", ref_name: "main" };
  assert.deepEqual(runningJobs(path, { github, inputs }), ["publish"]);
});

test("a Stable tag still starts every production release workflow", () => {
  const tag = "v0.21.4";
  assert.deepEqual(
    startedWorkflows({ name: "push", tag }),
    PRODUCTION_PUBLISHERS.filter((path) => !path.endsWith("deploy-website.yml")),
  );
  const github = { event_name: "push", ref: `refs/tags/${tag}`, ref_name: tag };
  assert.deepEqual(runningJobs(".github/workflows/npm-release.yml", { github }), ["publish"]);

  const release = { tag_name: tag, prerelease: false, draft: false };
  assert.deepEqual(startedWorkflows({ name: "release", action: "published" }), [
    ".github/workflows/deploy-website.yml",
  ]);
  assert.ok(
    runningJobs(".github/workflows/deploy-website.yml", {
      github: { event_name: "release", event: { action: "published", release } },
    }).length > 0,
  );
});

test("release-ios-beta.yml is retired and a Beta tag launches no EAS iOS or npm workflows", () => {
  assert.equal(workflows.has("packages/app/.eas/workflows/release-ios-beta.yml"), false);
  const tag = "v0.21.4-beta.1";
  const started = startedWorkflows({ name: "push", tag });
  assert.deepEqual(
    started.filter((path) => path.startsWith("packages/app/.eas/workflows/")),
    [],
  );
  const github = { event_name: "push", ref: `refs/tags/${tag}`, ref_name: tag };
  assert.deepEqual(runningJobs(".github/workflows/npm-release.yml", { github }), []);
});

test("a stray Nightly version tag never submits a production mobile build", () => {
  const started = startedWorkflows({ name: "push", tag: `v${NIGHTLY_VERSION}` });
  assert.ok(!started.includes("packages/app/.eas/workflows/release-mobile.yml"));
  assert.ok(!started.includes("packages/app/.eas/workflows/nightly-ios.yml"));
  const github = {
    event_name: "push",
    ref: `refs/tags/v${NIGHTLY_VERSION}`,
    ref_name: `v${NIGHTLY_VERSION}`,
  };
  assert.deepEqual(runningJobs(".github/workflows/npm-release.yml", { github }), []);
});

test("gpui-nightly workflow routes manual dispatch vs workflow_run cleanly and gates public upload on both builds, macOS signing, and GPUI_NIGHTLY_UPLOAD", () => {
  const path = ".github/workflows/gpui-nightly.yml";
  const workflow = workflows.get(path);
  const triggers = triggersOf(workflow);
  assert.deepEqual(Object.keys(triggers).sort(), ["workflow_dispatch", "workflow_run"]);
  assert.deepEqual(triggers.workflow_run, {
    workflows: ["Nightly"],
    branches: ["main"],
    types: ["completed"],
  });

  // Ineligible workflow_run skips both builds and all staging/publish jobs.
  const workflowRunGithub = { event_name: "workflow_run", ref: "refs/heads/main" };
  assert.deepEqual(
    runningJobs(path, {
      github: workflowRunGithub,
      needs: { eligibility: { outputs: { eligible: "false" } } },
    }),
    ["eligibility"],
  );

  // Eligible workflow_run with both builds green + signed_notarized stages read-only even with upload off.
  const eligibleNeeds = {
    eligibility: { outputs: { eligible: "true" } },
    "build-macos": { result: "success", outputs: { signed_notarized: "true" } },
    "build-linux": { result: "success" },
    "stage-nightly": { result: "success" },
  };
  assert.deepEqual(
    runningJobs(path, {
      github: workflowRunGithub,
      needs: eligibleNeeds,
      vars: {},
    }),
    ["eligibility", "build-macos", "build-linux", "stage-nightly"],
  );

  // Only when GPUI_NIGHTLY_UPLOAD == 'true' does publish-nightly run; manual publish never runs on workflow_run.
  assert.deepEqual(
    runningJobs(path, {
      github: workflowRunGithub,
      needs: eligibleNeeds,
      vars: { GPUI_NIGHTLY_UPLOAD: "true" },
    }),
    ["eligibility", "build-macos", "build-linux", "stage-nightly", "publish-nightly"],
  );

  // Unnotarized macOS or failed Linux blocks both stage-nightly and publish-nightly.
  assert.deepEqual(
    runningJobs(path, {
      github: workflowRunGithub,
      needs: {
        ...eligibleNeeds,
        "build-macos": { result: "success", outputs: { signed_notarized: "false" } },
      },
      vars: { GPUI_NIGHTLY_UPLOAD: "true" },
    }),
    ["eligibility", "build-macos", "build-linux"],
  );
  assert.deepEqual(
    runningJobs(path, {
      github: workflowRunGithub,
      needs: {
        ...eligibleNeeds,
        "build-linux": { result: "failure" },
      },
      vars: { GPUI_NIGHTLY_UPLOAD: "true" },
    }),
    ["eligibility", "build-macos", "build-linux"],
  );

  // Manual dispatch keeps platform selection and publish=false dry-run semantics without touching Nightly upload.
  const dispatchGithub = { event_name: "workflow_dispatch", ref: "refs/heads/main" };
  assert.deepEqual(
    runningJobs(path, {
      github: dispatchGithub,
      inputs: { platform: "all", publish: "true" },
      needs: eligibleNeeds,
      vars: { GPUI_NIGHTLY_UPLOAD: "true" },
    }),
    ["eligibility", "build-macos", "build-linux", "publish"],
  );
  assert.deepEqual(
    runningJobs(path, {
      github: dispatchGithub,
      inputs: { platform: "all", publish: "false" },
      needs: eligibleNeeds,
      vars: { GPUI_NIGHTLY_UPLOAD: "true" },
    }),
    ["eligibility", "build-macos", "build-linux"],
  );
  assert.deepEqual(
    runningJobs(path, {
      github: dispatchGithub,
      inputs: { platform: "macos", publish: "false" },
      needs: eligibleNeeds,
    }),
    ["eligibility", "build-macos"],
  );
});
