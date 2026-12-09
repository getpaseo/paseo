import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PUBLISH_WORKSPACES } from "./publish-release-packages.mjs";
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

const exactVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

test("exact versions reject ranges and accept prerelease and build metadata", () => {
  for (const version of ["1.2.3", "1.2.3-beta.1", "1.2.3+build.1"]) {
    assert.match(version, exactVersion);
  }
  for (const version of ["^1.2.3", "~1.2.3", "*", ">=1.2.3", "1.2.3 || 2.0.0", "1.2", "1.2.3-01"]) {
    assert.doesNotMatch(version, exactVersion);
  }
});

const publishedManifests = PUBLISH_WORKSPACES.map((packageName) => {
  const workspace = packageName.replace("@getpaseo/", "");
  const manifest = JSON.parse(
    readFileSync(new URL(`../packages/${workspace}/package.json`, import.meta.url), "utf8"),
  );
  return { workspace, manifest };
});

test("published runtime dependencies use exact versions", () => {
  for (const { workspace, manifest } of publishedManifests) {
    for (const section of ["dependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        assert.match(version, exactVersion, `${workspace} ${section}: ${name}@${version}`);
      }
    }
  }
});

// `npm install -g` resolves each published package on its own, without our lockfile.
// Two versions of one library then meet at runtime, as two copies of zod did in #12393.
// Peers count: npm installs them for a global package too.
test("published workspaces agree on each shared dependency version", () => {
  // The plugin SDK speaks ACP 1.x and the daemon's own ACP client is still on 0.x.
  const separateVersions = new Set(["@agentclientprotocol/sdk"]);
  const declarations = new Map();
  for (const { workspace, manifest } of publishedManifests) {
    for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        if (separateVersions.has(name)) continue;
        declarations.set(name, [...(declarations.get(name) ?? []), { workspace, version }]);
      }
    }
  }

  for (const [name, declared] of declarations) {
    if (declared.length === 1) continue;
    const summary = declared.map(({ workspace, version }) => `${workspace} ${version}`).join(", ");
    assert.equal(new Set(declared.map(({ version }) => version)).size, 1, `${name}: ${summary}`);
    assert.match(declared[0].version, exactVersion, `${name}: ${summary}`);
  }
});
