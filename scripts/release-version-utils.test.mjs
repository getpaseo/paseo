import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  compareReleaseVersions,
  computeNextReleaseVersion,
  getReleaseInfoFromSourceTag,
  parseReleaseVersion,
} from "./release-version-utils.mjs";

test("computes the next beta patch from a stable version", () => {
  assert.equal(computeNextReleaseVersion("0.1.59", "beta-patch"), "0.1.60-beta.1");
});

test("advances beta versions", () => {
  assert.equal(computeNextReleaseVersion("0.1.60-beta.1", "beta-next"), "0.1.60-beta.2");
});

test("promotes beta versions to stable", () => {
  assert.equal(computeNextReleaseVersion("0.1.60-beta.2", "promote"), "0.1.60");
});

test("parses beta release metadata", () => {
  assert.deepEqual(parseReleaseVersion("0.1.60-beta.1"), {
    version: "0.1.60-beta.1",
    major: 0,
    minor: 1,
    patch: 60,
    prerelease: "beta.1",
    baseVersion: "0.1.60",
    isPrerelease: true,
    isBeta: true,
    betaNumber: 1,
  });
});

test("emits beta release info from tags", () => {
  assert.deepEqual(getReleaseInfoFromSourceTag("v0.1.60-beta.1"), {
    sourceTag: "v0.1.60-beta.1",
    releaseTag: "v0.1.60-beta.1",
    version: "0.1.60-beta.1",
    baseVersion: "0.1.60",
    prerelease: "beta.1",
    isPrerelease: true,
    isBeta: true,
    betaNumber: 1,
    releaseType: "prerelease",
    releaseChannel: "beta",
    isSmokeTag: false,
  });
});

test("rejects non-beta prerelease versions", () => {
  assert.throws(() => parseReleaseVersion("0.1.60-canary.1"), /Expected beta prerelease versions/);
});

test("compares stable and beta release versions in semver order", () => {
  assert.equal(compareReleaseVersions("0.17.0-beta.1", "0.16.2"), 1);
  assert.equal(compareReleaseVersions("0.17.0-beta.2", "0.17.0-beta.1"), 1);
  assert.equal(compareReleaseVersions("0.17.0", "0.17.0-beta.2"), 1);
  assert.equal(compareReleaseVersions("0.17.0-beta.2", "0.17.0"), -1);
  assert.equal(compareReleaseVersions("0.16.3", "0.17.0-beta.1"), -1);
  assert.equal(compareReleaseVersions("0.16.3", "0.16.2"), 1);
  assert.equal(compareReleaseVersions("0.17.0", "0.17.0"), 0);
  assert.equal(compareReleaseVersions("0.17.0-beta.2", "0.17.0-beta.2"), 0);
});

test("CLI and server runtime dependencies use exact versions", () => {
  const require = createRequire(new URL("../packages/server/package.json", import.meta.url));
  const semver = require("semver");
  for (const workspace of ["cli", "server"]) {
    const manifest = JSON.parse(
      readFileSync(new URL(`../packages/${workspace}/package.json`, import.meta.url), "utf8"),
    );
    for (const section of ["dependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        assert.ok(
          semver.valid(version) && /^[0-9]/.test(version) && !/\s/.test(version),
          `${workspace} ${section}: ${name}@${version}`,
        );
      }
    }
  }
});
