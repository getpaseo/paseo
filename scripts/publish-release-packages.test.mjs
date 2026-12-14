import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  PUBLISH_WORKSPACES,
  getNpmStdio,
  prepareCanary,
  publishReleasePackages as publish,
} from "./publish-release-packages.mjs";

function publishReleasePackages(options, deps = {}) {
  return publish(options, {
    ...deps,
    checkVersion:
      deps.checkVersion ??
      ((pkg, version) => deps.runNpm(["view", `${pkg}@${version}`, "version", "--json"])),
  });
}

const noSleep = () => Promise.resolve();

function ok(stdout = "") {
  return { status: 0, stdout, stderr: "" };
}

function fail(stderr = "", status = 1, stdout = "") {
  return { status, stdout, stderr };
}

test("publishes all workspaces in dependency order, waits for propagation, and advances beta dist-tag on stable", async () => {
  const calls = [];
  const published = new Set();

  await publishReleasePackages(
    { version: "0.17.0", beta: false, dryRun: false },
    {
      sleep: noSleep,
      runNpm(args) {
        calls.push(args);
        if (args[0] === "view" && args[2] === "version") {
          const spec = args[1];
          return published.has(spec) ? ok(JSON.stringify("0.17.0")) : fail("npm error code E404");
        }
        if (args[0] === "publish") {
          const pkg = args
            .find((arg) => arg.startsWith("--workspace="))
            .slice("--workspace=".length);
          published.add(`${pkg}@0.17.0`);
          return ok();
        }
        if (args[0] === "view" && args[2] === "dist-tags") {
          return ok(JSON.stringify({ latest: "0.16.2", beta: "0.17.0-beta.2" }));
        }
        if (args[0] === "dist-tag" && args[1] === "add") {
          return ok();
        }
        throw new Error(`Unexpected npm args: ${args.join(" ")}`);
      },
    },
  );

  const publishOrder = calls
    .filter((args) => args[0] === "publish")
    .map((args) => args.find((arg) => arg.startsWith("--workspace=")).slice("--workspace=".length));
  assert.deepEqual(publishOrder, PUBLISH_WORKSPACES);

  const betaTagUpdates = calls
    .filter((args) => args[0] === "dist-tag" && args[1] === "add")
    .map((args) => [args[2], args[3]]);
  assert.deepEqual(
    betaTagUpdates,
    PUBLISH_WORKSPACES.map((pkg) => [`${pkg}@0.17.0`, "beta"]),
  );
});

test("skips already-published packages cleanly so partial failures can be rerun", async () => {
  const published = new Set([
    "@getpaseo/highlight@0.17.0-beta.2",
    "@getpaseo/relay@0.17.0-beta.2",
    "@getpaseo/protocol@0.17.0-beta.2",
  ]);
  const publishTargets = [];

  await publishReleasePackages(
    { version: "0.17.0-beta.2", beta: true, dryRun: false },
    {
      sleep: noSleep,
      runNpm(args) {
        if (args[0] === "view" && args[2] === "dist-tags") return ok("{}");
        if (args[0] === "view" && args[2] === "version") {
          return published.has(args[1])
            ? ok(JSON.stringify("0.17.0-beta.2"))
            : fail("npm error code E404");
        }
        if (args[0] === "publish") {
          assert.ok(args.includes("--tag") && args.includes("beta"));
          const pkg = args
            .find((arg) => arg.startsWith("--workspace="))
            .slice("--workspace=".length);
          publishTargets.push(pkg);
          published.add(`${pkg}@0.17.0-beta.2`);
          return ok();
        }
        throw new Error(`Unexpected npm args: ${args.join(" ")}`);
      },
    },
  );

  assert.deepEqual(publishTargets, [
    "@getpaseo/client",
    "@getpaseo/plugin",
    "@getpaseo/server",
    "@getpaseo/cli",
  ]);
});

test("retries transient publish errors, waits for delayed registry propagation, and recovers EPUBLISHCONFLICT after timeout", async () => {
  const attempts = new Map();
  const visibilityChecks = new Map();
  const published = new Set();

  await publishReleasePackages(
    { version: "0.17.0-beta.2", beta: true, dryRun: false },
    {
      sleep: noSleep,
      runNpm(args) {
        if (args[0] === "view" && args[2] === "dist-tags") return ok("{}");
        if (args[0] === "view" && args[2] === "version") {
          const spec = args[1];
          if (!published.has(spec)) {
            return fail("npm error code E404");
          }
          const count = (visibilityChecks.get(spec) ?? 0) + 1;
          visibilityChecks.set(spec, count);
          // Simulate npm CDN lag on @getpaseo/server for 2 polls before becoming visible.
          if (spec === "@getpaseo/server@0.17.0-beta.2" && count < 3) {
            return fail("npm error code E404");
          }
          return ok(JSON.stringify("0.17.0-beta.2"));
        }
        if (args[0] === "publish") {
          const pkg = args
            .find((arg) => arg.startsWith("--workspace="))
            .slice("--workspace=".length);
          const count = (attempts.get(pkg) ?? 0) + 1;
          attempts.set(pkg, count);
          if (pkg === "@getpaseo/client" && count === 1) {
            return fail("npm error code E503\n503 Service Unavailable");
          }
          if (pkg === "@getpaseo/server" && count === 1) {
            // Timed out after npm accepted the tarball.
            published.add(`${pkg}@0.17.0-beta.2`);
            return fail("npm error code ETIMEDOUT");
          }
          if (pkg === "@getpaseo/server" && count === 2) {
            return fail(
              "npm error code E403\nYou cannot publish over the previously published versions: 0.17.0-beta.2.",
            );
          }
          published.add(`${pkg}@0.17.0-beta.2`);
          return ok();
        }
        throw new Error(`Unexpected npm args: ${args.join(" ")}`);
      },
    },
  );

  assert.equal(attempts.get("@getpaseo/client"), 2);
  assert.equal(attempts.get("@getpaseo/server"), 2);
  assert.equal(visibilityChecks.get("@getpaseo/server@0.17.0-beta.2"), 3);
});

test("does not retry deterministic npm auth errors", async () => {
  let publishAttempts = 0;

  await assert.rejects(
    () =>
      publishReleasePackages(
        { version: "0.17.0-beta.2", beta: true, dryRun: false },
        {
          sleep: noSleep,
          runNpm(args) {
            if (args[0] === "view" && args[2] === "dist-tags") return ok("{}");
            if (args[0] === "view") {
              return fail("npm error code E404");
            }
            publishAttempts += 1;
            return fail("npm error code ENEEDAUTH\nYou must be logged in to publish packages.");
          },
        },
      ),
    /ENEEDAUTH|logged in/,
  );

  assert.equal(publishAttempts, 1);
});

test("leaves beta dist-tag untouched when a stable hotfix is older than the active beta", async () => {
  const calls = [];
  const published = new Set();

  await publishReleasePackages(
    { version: "0.16.3", beta: false, dryRun: false },
    {
      sleep: noSleep,
      runNpm(args) {
        calls.push(args);
        if (args[0] === "view" && args[2] === "version") {
          return published.has(args[1])
            ? ok(JSON.stringify("0.16.3"))
            : fail("npm error code E404");
        }
        if (args[0] === "publish") {
          const pkg = args
            .find((arg) => arg.startsWith("--workspace="))
            .slice("--workspace=".length);
          published.add(`${pkg}@0.16.3`);
          return ok();
        }
        if (args[0] === "view" && args[2] === "dist-tags") {
          return ok(JSON.stringify({ latest: "0.16.2", beta: "0.17.0-beta.1" }));
        }
        throw new Error(`Unexpected npm args: ${args.join(" ")}`);
      },
    },
  );

  assert.equal(
    calls.some((args) => args[0] === "dist-tag"),
    false,
  );
});

test("rejects channel and version mismatches", async () => {
  await assert.rejects(
    () =>
      publishReleasePackages(
        { version: "0.17.0-beta.2", beta: false, dryRun: true },
        { runNpm: () => ok(), sleep: noSleep },
      ),
    /prerelease.*--beta/i,
  );

  await assert.rejects(
    () =>
      publishReleasePackages(
        { version: "0.17.0", beta: true, dryRun: true },
        { runNpm: () => ok(), sleep: noSleep },
      ),
    /stable.*--beta/i,
  );
});

test("dry-run skips registry queries, propagation polling, and dist-tag sync", async () => {
  const calls = [];

  await publishReleasePackages(
    { version: "0.17.0", beta: false, dryRun: true },
    {
      sleep: noSleep,
      runNpm(args) {
        calls.push(args);
        return ok();
      },
    },
  );

  assert.equal(calls.length, PUBLISH_WORKSPACES.length);
  for (const args of calls) {
    assert.equal(args[0], "publish");
    assert.ok(args.includes("--dry-run"));
    assert.ok(args.includes("--force"));
  }
});

test("inherits TTY stdin/stdout for interactive publish and dist-tag OTP prompts while keeping stderr piped", () => {
  assert.deepEqual(getNpmStdio({ interactive: true, stdinIsTTY: true, stdoutIsTTY: true }), [
    "inherit",
    "inherit",
    "pipe",
  ]);
  assert.deepEqual(getNpmStdio({ interactive: false, stdinIsTTY: true, stdoutIsTTY: true }), [
    "ignore",
    "pipe",
    "pipe",
  ]);
  assert.deepEqual(getNpmStdio({ interactive: true, stdinIsTTY: false, stdoutIsTTY: true }), [
    "ignore",
    "pipe",
    "pipe",
  ]);
});

test("marks publish and dist-tag invocations interactive and forwards --otp when supplied", async () => {
  const recorded = [];
  const published = new Set();

  await publishReleasePackages(
    { version: "0.17.0", beta: false, dryRun: false, otp: "123456" },
    {
      sleep: noSleep,
      runNpm(args, options) {
        recorded.push({ args, interactive: Boolean(options?.interactive) });
        if (args[0] === "view" && args[2] === "version") {
          return published.has(args[1])
            ? ok(JSON.stringify("0.17.0"))
            : fail("npm error code E404");
        }
        if (args[0] === "publish") {
          const pkg = args
            .find((arg) => arg.startsWith("--workspace="))
            .slice("--workspace=".length);
          published.add(`${pkg}@0.17.0`);
          return ok();
        }
        if (args[0] === "view" && args[2] === "dist-tags") {
          return ok(JSON.stringify({ latest: "0.16.2", beta: "0.17.0-beta.2" }));
        }
        return ok();
      },
    },
  );

  for (const entry of recorded) {
    if (entry.args[0] === "view") {
      assert.equal(entry.interactive, false);
    } else {
      assert.equal(entry.interactive, true);
      assert.ok(entry.args.includes("--otp=123456"));
    }
  }
});

test("published workspaces identify their repository and directory", () => {
  for (const workspace of PUBLISH_WORKSPACES) {
    const directory = `packages/${workspace.split("/")[1]}`;
    const pkg = JSON.parse(readFileSync(new URL(`../${directory}/package.json`, import.meta.url)));
    assert.deepEqual(pkg.repository, {
      type: "git",
      url: "git+https://github.com/getpaseo/paseo.git",
      directory,
    });
  }
});

test("tagged releases select the channel and reject a mismatched tag", async () => {
  const calls = [];
  await publishReleasePackages(
    { version: "0.17.0-beta.2", tag: "v0.17.0-beta.2", dryRun: true },
    {
      runNpm: (args) => {
        calls.push(args);
        return ok();
      },
      sleep: noSleep,
    },
  );
  assert.ok(calls.every((args) => args.includes("beta")));
  await assert.rejects(
    () =>
      publishReleasePackages(
        { version: "0.17.0", tag: "v0.17.1", dryRun: true },
        { runNpm: () => ok(), sleep: noSleep },
      ),
    /tag.*version/i,
  );
});

test("refuses an older beta retry before it can move any newer beta tag backward", async () => {
  const calls = [];
  await assert.rejects(
    () =>
      publishReleasePackages(
        { version: "0.17.0-beta.1", beta: true },
        {
          sleep: noSleep,
          runNpm(args) {
            calls.push(args);
            if (args[0] === "view" && args[2] === "dist-tags")
              return ok(
                JSON.stringify({
                  beta: args[1] === "@getpaseo/client" ? "0.17.0-beta.2" : "0.17.0-beta.1",
                }),
              );
            throw new Error("must not publish");
          },
        },
      ),
    /newer.*beta/i,
  );
  assert.ok(calls.every((args) => args[0] === "view"));
});

test("canary publishes selected workspaces only with the canary tag", async () => {
  for (const target of ["@getpaseo/highlight", "all"]) {
    const calls = [];
    const version = "0.17.0-canary.123";
    const published = new Set();
    await publishReleasePackages(
      { version, canarySuffix: "canary.123", package: target },
      {
        sleep: noSleep,
        runNpm(args) {
          calls.push(args);
          if (args[0] === "view" && args[2] === "version") {
            return published.has(args[1]) ? ok(JSON.stringify(version)) : fail("E404");
          }
          if (args[0] === "publish") {
            published.add(
              `${args.find((arg) => arg.startsWith("--workspace=")).slice(12)}@${version}`,
            );
            return ok();
          }
          throw new Error(`Unexpected npm call: ${args.join(" ")}`);
        },
      },
    );
    const publishes = calls.filter((args) => args[0] === "publish");
    assert.deepEqual(
      publishes.map((args) => args[1].slice(12)),
      target === "all" ? PUBLISH_WORKSPACES : [target],
    );
    for (const args of publishes) assert.deepEqual(args.slice(-2), ["--tag", "canary"]);
    assert.ok(calls.every((args) => args[0] !== "dist-tag" && args[2] !== "dist-tags"));
  }
});

test("canary rejects unsafe suffixes and non-leaf targets", async () => {
  for (const suffix of ["", "beta.1", "canary.1;echo", "canary..1"]) {
    await assert.rejects(
      () =>
        publishReleasePackages({
          version: `0.17.0-${suffix}`,
          canarySuffix: suffix,
          package: "all",
        }),
      /canary/i,
    );
  }
  await assert.rejects(
    () =>
      publishReleasePackages({
        version: "0.17.0-canary.1",
        canarySuffix: "canary.1",
        package: "@getpaseo/cli",
      }),
    /package/i,
  );
});

test("canary stamping leaves private app versions intact and updates published dependencies", () => {
  mkdirSync(path.join(process.cwd(), ".artifacts"), { recursive: true });
  const dir = mkdtempSync(path.join(process.cwd(), ".artifacts", "canary-test-"));
  try {
    const write = (file, value) => {
      const target = path.join(dir, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(value));
    };
    write("package.json", {
      version: "0.17.0",
      workspaces: ["packages/app", "packages/highlight", "packages/client"],
    });
    write("packages/app/package.json", { name: "@getpaseo/app", private: true, version: "0.17.0" });
    write("packages/highlight/package.json", { name: "@getpaseo/highlight", version: "0.17.0" });
    write("packages/client/package.json", {
      name: "@getpaseo/client",
      version: "0.17.0",
      dependencies: { "@getpaseo/highlight": "0.17.0" },
    });
    prepareCanary("canary.123", "all", dir);
    const read = (file) => JSON.parse(readFileSync(path.join(dir, file), "utf8"));
    assert.equal(read("packages/app/package.json").version, "0.17.0");
    assert.equal(read("packages/highlight/package.json").version, "0.17.0-canary.123");
    assert.equal(
      read("packages/client/package.json").dependencies["@getpaseo/highlight"],
      "0.17.0-canary.123",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("canary rejects an existing version rather than reporting a successful publish", async () => {
  await assert.rejects(
    () =>
      publishReleasePackages(
        { version: "0.17.0-canary.1", canarySuffix: "canary.1", package: "@getpaseo/highlight" },
        { runNpm: () => ok(JSON.stringify("0.17.0-canary.1")), sleep: noSleep },
      ),
    /already published/i,
  );
});

test("canary reports a publish conflict instead of accepting an existing version", async () => {
  await assert.rejects(
    () =>
      publishReleasePackages(
        { version: "0.17.0-canary.1", canarySuffix: "canary.1", package: "@getpaseo/highlight" },
        {
          runNpm: (args) => (args[0] === "view" ? fail("E404") : fail("EPUBLISHCONFLICT")),
          sleep: noSleep,
        },
      ),
    /EPUBLISHCONFLICT/,
  );
});

test("rejects a package selector without a canary suffix before invoking npm", async () => {
  let called = false;
  await assert.rejects(
    () =>
      publishReleasePackages(
        { version: "0.17.0", package: "@getpaseo/highlight" },
        {
          runNpm() {
            called = true;
            return ok();
          },
          sleep: noSleep,
        },
      ),
    /canary suffix/i,
  );
  assert.equal(called, false);
});

test("publishes the whole wave before checking visibility through extended lag", async () => {
  const published = new Set();
  const checks = new Map();
  await publishReleasePackages(
    { version: "0.17.0-beta.2", beta: true },
    {
      sleep: noSleep,
      runNpm(args) {
        if (args[0] === "view" && args[2] === "dist-tags") return ok("{}");
        if (args[0] === "publish") {
          published.add(args[1].slice(12));
          return ok();
        }
        if (args[0] === "view") {
          if (published.size < 7) return fail("E404");
          const count = (checks.get(args[1]) ?? 0) + 1;
          checks.set(args[1], count);
          return count > 15 ? ok(JSON.stringify("0.17.0-beta.2")) : fail("E404");
        }
        throw new Error("unexpected call");
      },
    },
  );
  assert.equal(published.size, 7);
  assert.equal(checks.size, 7);
});

test("surfaces successful publish and dist-tag notices and retries indexing errors", async () => {
  const published = new Set();
  const attempts = new Map();
  let stderr = "";
  await publishReleasePackages(
    { version: "0.17.0" },
    {
      sleep: noSleep,
      writeStderr: (chunk) => {
        stderr += chunk;
      },
      runNpm(args) {
        if (args[0] === "view" && args[2] === "dist-tags") return ok("{}");
        if (args[0] === "view") return published.has(args[1]) ? ok('"0.17.0"') : fail("E404");
        if (args[0] === "publish") {
          published.add(`${args[1].slice(12)}@0.17.0`);
          return { ...ok(), stderr: "Signed provenance statement\n" };
        }
        const count = (attempts.get(args[2]) ?? 0) + 1;
        attempts.set(args[2], count);
        if (count < 3) return fail(count === 1 ? "E404" : "E409");
        return { ...ok(), stderr: "dist-tag notice\n" };
      },
    },
  );
  assert.match(stderr, /Signed provenance statement/);
  assert.match(stderr, /dist-tag notice/);
  assert.deepEqual([...attempts.values()], Array(7).fill(3));
});

test("final visibility checks run concurrently and exhaust the configured window", async () => {
  let published = 0;
  let checks = 0;
  let sleeps = 0;
  await assert.rejects(
    () =>
      publishReleasePackages(
        { version: "0.17.0-canary.123", canarySuffix: "canary.123", package: "all" },
        {
          visibilityAttempts: 4,
          sleep: async () => {
            sleeps++;
          },
          checkVersion: async () => {
            if (published === 7) checks++;
            return fail("E404");
          },
          runNpm(args) {
            assert.equal(args[0], "publish");
            published++;
            return ok();
          },
        },
      ),
    /did not become visible/,
  );
  assert.equal(published, 7);
  assert.equal(checks, 28);
  assert.equal(sleeps, 21);
});

test("visibility timeout includes time spent in registry requests", async () => {
  let time = 0;
  let published = false;
  let checks = 0;
  await assert.rejects(
    () =>
      publishReleasePackages(
        {
          version: "0.17.0-canary.123",
          canarySuffix: "canary.123",
          package: "@getpaseo/highlight",
        },
        {
          now: () => time,
          sleep: async (ms) => {
            time += ms;
          },
          visibilityTimeoutMs: 600_000,
          checkVersion: async () => {
            if (published) {
              checks++;
              time += 15_000;
            }
            return fail(published ? "ETIMEDOUT" : "E404");
          },
          runNpm() {
            published = true;
            return ok();
          },
        },
      ),
    /visibility timeout/,
  );
  assert.ok(time <= 615_000);
  assert.ok(checks < 121);
});

test("dist-tag retry deadline includes time spent in npm", async () => {
  let time = 0;
  let attempts = 0;
  await assert.rejects(
    () =>
      publishReleasePackages(
        { version: "0.17.0" },
        {
          now: () => time,
          sleep: async (ms) => {
            time += ms;
          },
          checkVersion: async () => fail("E404"),
          runNpm(args, options) {
            if (args[0] === "view") return ok("{}");
            if (args[0] === "publish") return ok();
            attempts++;
            assert.ok(options.timeout <= 600_000 - time);
            time += Math.min(75_000, options.timeout);
            return fail("E503");
          },
        },
      ),
    /Failed to move beta dist-tag/,
  );
  assert.ok(attempts < 121);
  assert.equal(time, 600_000);
});

test("default visibility wait succeeds past 10 minutes within the 20-minute window", async () => {
  let time = 0;
  const published = new Set();

  await publishReleasePackages(
    { version: "0.17.1" },
    {
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
      checkVersion: async (pkg, version) => {
        if (!published.has(`${pkg}@${version}`)) return fail("E404");
        if (pkg === "@getpaseo/server" && time < 615_000) return fail("E404");
        return ok(JSON.stringify(version));
      },
      runNpm(args) {
        if (args[0] === "view" && args[2] === "dist-tags") return ok("{}");
        if (args[0] === "dist-tag") return ok();
        if (args[0] === "publish") {
          const pkg = args
            .find((arg) => arg.startsWith("--workspace="))
            .slice("--workspace=".length);
          published.add(`${pkg}@0.17.1`);
          return ok();
        }
        throw new Error(`Unexpected npm args: ${args.join(" ")}`);
      },
    },
  );

  assert.equal(time, 615_000);
});

test("default visibility wait times out at 20 minutes with aligned poll count", async () => {
  let time = 0;
  let published = false;
  let checks = 0;

  await assert.rejects(
    () =>
      publishReleasePackages(
        {
          version: "0.17.0-canary.123",
          canarySuffix: "canary.123",
          package: "@getpaseo/highlight",
        },
        {
          now: () => time,
          sleep: async (ms) => {
            time += ms;
          },
          checkVersion: async () => {
            if (published) checks++;
            return fail("E404");
          },
          runNpm() {
            published = true;
            return ok();
          },
        },
      ),
    /visibility timeout/,
  );
  assert.equal(time, 1_200_000);
  assert.equal(checks, 240);

  let nonAdvancingChecks = 0;
  let nonAdvancingPublished = false;
  await assert.rejects(
    () =>
      publishReleasePackages(
        {
          version: "0.17.0-canary.123",
          canarySuffix: "canary.123",
          package: "@getpaseo/highlight",
        },
        {
          now: () => 0,
          sleep: noSleep,
          checkVersion: async () => {
            if (nonAdvancingPublished) nonAdvancingChecks++;
            return fail("E404");
          },
          runNpm() {
            nonAdvancingPublished = true;
            return ok();
          },
        },
      ),
    /after 241 checks or the visibility timeout/,
  );
  assert.equal(nonAdvancingChecks, 241);
});
