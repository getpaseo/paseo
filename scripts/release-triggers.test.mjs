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

// Evaluates a GitHub expression. Missing context reads as undefined, like
// GitHub's null, and job results read from `needs`.
function evaluate(expression, context) {
  const source = expression
    .trim()
    .replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1")
    .replace(/\bneeds\.([\w-]+)/g, 'needs["$1"]')
    .replace(/([\w\]])\.(?=[A-Za-z_])/g, "$1?.");
  return runInNewContext(source, {
    always: () => true,
    cancelled: () => false,
    success: () => true,
    failure: () => false,
    startsWith: (value, prefix) => String(value ?? "").startsWith(prefix),
    contains: (value, search) => String(value ?? "").includes(search),
    format: (template, ...values) =>
      template.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)])),
    needs: {},
    vars: {},
    env: {},
    inputs: {},
    ...context,
  });
}

// Renders a value that embeds expressions in text, such as a concurrency group.
function render(template, context) {
  return template.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_, expression) =>
    String(evaluate(expression, context)),
  );
}

function runningJobs(path, context) {
  const workflow = workflows.get(path);
  return Object.entries(workflow.jobs)
    .filter(([, job]) => job.if === undefined || evaluate(String(job.if), context))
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
  "packages/app/.eas/workflows/release-ios-beta.yml",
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

test("a Nightly retry dispatches builds only for the platforms it is missing", () => {
  const github = { event_name: "workflow_dispatch", ref: "refs/heads/main" };
  const jobsFor = (platforms) =>
    runningJobs(".github/workflows/nightly.yml", {
      github,
      needs: { plan: { outputs: { action: "build", publish: "true", platforms } } },
    }).filter((job) => job === "desktop" || job === "npm");
  assert.deepEqual(jobsFor("macos windows linux npm"), ["desktop", "npm"]);
  assert.deepEqual(jobsFor("windows"), ["desktop"]);
  assert.deepEqual(jobsFor("npm"), ["npm"]);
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
  const dispatched = [...source.matchAll(/run-workflow-and-wait\.sh ([\w.-]+)/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(dispatched.sort(), ["desktop-release.yml", "npm-release.yml"]);
  assert.match(source, /^  NIGHTLY_TAG: 0\.0\.0-nightly$/m);
  assert.ok(source.includes(`NIGHTLY_TAG: ${NIGHTLY_RELEASE_TAG}`));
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
  const workflow = workflows.get(path);
  assert.equal(evaluate(workflow.env.SHOULD_PUBLISH, { github, inputs }), false);
  assert.equal(evaluate(workflow.env.NIGHTLY_VERSION, { github, inputs }), NIGHTLY_VERSION);
  assert.equal(
    evaluate(workflow["run-name"], { github, inputs }),
    `Desktop Nightly ${NIGHTLY_VERSION}`,
  );
  assert.equal(
    render(workflow.concurrency.group, { github, inputs }),
    `desktop-release-${NIGHTLY_VERSION}`,
  );
  // Provenance comes from the build run, which refuses a commit other than its own.
  const activeSteps = (job, env) =>
    workflow.jobs[job].steps
      .filter((step) => step.if === undefined || evaluate(step.if, { github, inputs, env }))
      .map((step) => step.name ?? step.uses);
  const nightlyEnv = { SHOULD_PUBLISH: "false", IS_SMOKE_TAG: "false", RELEASE_CHANNEL: "nightly" };
  const stableEnv = { SHOULD_PUBLISH: "true", IS_SMOKE_TAG: "false", RELEASE_CHANNEL: "latest" };
  for (const job of ["publish-macos", "publish-linux", "publish-windows"]) {
    const nightlySteps = activeSteps(job, nightlyEnv);
    assert.ok(nightlySteps.includes("Verify Nightly source"), job);
    assert.ok(
      nightlySteps.indexOf("Verify Nightly source") <
        nightlySteps.indexOf("Attest desktop binaries"),
      job,
    );
    assert.ok(!nightlySteps.includes("Upload desktop artifacts to release"), job);
    const stableSteps = activeSteps(job, stableEnv);
    assert.ok(!stableSteps.includes("Verify Nightly source"), job);
    assert.ok(stableSteps.includes("Verify attestation source"), job);
    assert.ok(stableSteps.includes("Attest desktop binaries"), job);
  }
  // Dispatching with publish=true still never publishes a Nightly build.
  const publishInputs = { ...inputs, publish: "true" };
  const publishGithub = { ...github, event: { inputs: publishInputs } };
  assert.equal(evaluate(workflow.env.SHOULD_PUBLISH, { github: publishGithub }), false);
  assert.deepEqual(
    runningJobs(path, { github: publishGithub, inputs: publishInputs, needs }).filter(
      (job) => job === "create-release" || job === "finalize-rollout",
    ),
    [],
  );
});

test("a Nightly npm dispatch publishes under the nightly dist-tag and skips the canary path", () => {
  const path = ".github/workflows/npm-release.yml";
  const inputs = {
    nightly_version: NIGHTLY_VERSION,
    nightly_commit: "0123456789abcdef0123456789abcdef01234567",
    package: "@getpaseo/highlight",
    dry_run: false,
  };
  const github = { event_name: "workflow_dispatch", ref: "refs/heads/main", ref_name: "main" };
  const workflow = workflows.get(path);
  assert.deepEqual(runningJobs(path, { github, inputs }), ["publish"]);
  assert.equal(
    evaluate(workflow["run-name"], { github, inputs }),
    `NPM Nightly ${NIGHTLY_VERSION}`,
  );
  const env = { NIGHTLY_VERSION: evaluate(workflow.jobs.publish.env.NIGHTLY_VERSION, { inputs }) };
  const steps = new Set(
    workflow.jobs.publish.steps
      .filter((step) => step.if === undefined || evaluate(step.if, { github, inputs, env }))
      .map((step) => step.name ?? step.uses),
  );
  assert.ok(steps.has("Require the Nightly commit to be this run's commit"));
  assert.ok(steps.has("Publish Nightly packages"));
  assert.ok(steps.has("Stamp Nightly version"));
  assert.ok(!steps.has("Publish canary packages"));
  assert.ok(!steps.has("Stamp canary versions"));
  const publish = workflow.jobs.publish.steps.find(
    (step) => step.name === "Publish Nightly packages",
  );
  assert.match(publish.run, /--nightly/);
});

test("a Stable tag still starts every production release workflow", () => {
  const tag = "v0.21.4";
  assert.deepEqual(
    startedWorkflows({ name: "push", tag }),
    PRODUCTION_PUBLISHERS.filter(
      (path) => !path.endsWith("deploy-website.yml") && !path.endsWith("release-ios-beta.yml"),
    ),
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

test("a Beta tag reaches iOS TestFlight but no longer publishes npm packages", () => {
  const tag = "v0.21.4-beta.1";
  const started = startedWorkflows({ name: "push", tag });
  assert.ok(started.includes("packages/app/.eas/workflows/release-ios-beta.yml"));
  assert.ok(!started.includes("packages/app/.eas/workflows/release-mobile.yml"));
  const github = { event_name: "push", ref: `refs/tags/${tag}`, ref_name: tag };
  assert.deepEqual(runningJobs(".github/workflows/npm-release.yml", { github }), []);
});

test("a stray Nightly version tag never submits a production mobile build", () => {
  const started = startedWorkflows({ name: "push", tag: `v${NIGHTLY_VERSION}` });
  assert.ok(!started.includes("packages/app/.eas/workflows/release-mobile.yml"));
  assert.ok(!started.includes("packages/app/.eas/workflows/release-ios-beta.yml"));
  const github = {
    event_name: "push",
    ref: `refs/tags/v${NIGHTLY_VERSION}`,
    ref_name: `v${NIGHTLY_VERSION}`,
  };
  assert.deepEqual(runningJobs(".github/workflows/npm-release.yml", { github }), []);
});
