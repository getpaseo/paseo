import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLISH_WORKSPACES } from "./publish-release-packages.mjs";
import {
  compareReleaseVersions,
  computeNextReleaseVersion,
  computeNightlyVersion,
  getNightlyBuildInfo,
  getReleaseInfoFromSourceTag,
  isNightlyReleaseTag,
  nightlyReleaseTag,
  parseReleaseVersion,
} from "./release-version-utils.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
    isNightly: false,
    nightlyDate: null,
    nightlyBuild: null,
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

test("rejects prerelease versions other than beta and nightly", () => {
  assert.throws(() => parseReleaseVersion("0.1.60-canary.1"), /Expected beta prerelease versions/);
  assert.throws(() => parseReleaseVersion("0.1.60-nightly.2026121.1"), /Expected beta/);
  assert.throws(() => parseReleaseVersion("0.1.60-nightly.20261214.0"), /Expected beta/);
});

test("parses nightly versions", () => {
  const parsed = parseReleaseVersion("0.21.3-nightly.20261214.2");
  assert.equal(parsed.isNightly, true);
  assert.equal(parsed.isBeta, false);
  assert.equal(parsed.nightlyDate, "20261214");
  assert.equal(parsed.nightlyBuild, 2);
  assert.equal(parsed.baseVersion, "0.21.3");
});

test("orders nightlies by date and build, before the stable release they lead to", () => {
  const ascending = [
    "0.21.2",
    "0.21.3-nightly.20261214.1",
    "0.21.3-nightly.20261214.2",
    "0.21.3-nightly.20261214.10",
    "0.21.3-nightly.20261215.1",
    "0.21.3",
    "0.21.4-nightly.20261216.1",
  ];
  for (let index = 1; index < ascending.length; index += 1) {
    assert.equal(compareReleaseVersions(ascending[index], ascending[index - 1]), 1);
    assert.equal(compareReleaseVersions(ascending[index - 1], ascending[index]), -1);
  }
});

test("names the next nightly after the latest stable release", () => {
  const monday = new Date("2026-12-14T23:30:00.000Z");
  assert.equal(
    computeNightlyVersion({ stableVersion: "0.21.2", date: monday, publishedVersions: [] }),
    "0.21.3-nightly.20261214.1",
  );
  assert.equal(
    computeNightlyVersion({
      stableVersion: "0.21.2",
      date: monday,
      publishedVersions: ["0.21.3-nightly.20261213.4", "0.21.3-nightly.20261214.1"],
    }),
    "0.21.3-nightly.20261214.2",
  );
  // A Stable shipped earlier that day starts a new patch line but still increments N
  // so same-day mobile build numbers (YYYYMMDDNN) never collide across base versions.
  assert.equal(
    computeNightlyVersion({
      stableVersion: "0.21.3",
      date: monday,
      publishedVersions: ["0.21.3-nightly.20261214.1"],
    }),
    "0.21.4-nightly.20261214.2",
  );
  assert.equal(
    computeNightlyVersion({
      stableVersion: "0.21.3",
      date: new Date("2026-12-15T05:00:00.000Z"),
      publishedVersions: ["0.21.3-nightly.20261214.1", "0.21.4-nightly.20261214.2"],
    }),
    "0.21.4-nightly.20261215.1",
  );
  assert.throws(
    () =>
      computeNightlyVersion({
        stableVersion: "0.22.0-beta.1",
        date: monday,
        publishedVersions: [],
      }),
    /follow a stable release/,
  );
});

test("refuses to treat a nightly tag as a release source", () => {
  assert.throws(
    () => getReleaseInfoFromSourceTag("v0.21.3-nightly.20261214.1"),
    /never released from a tag/,
  );
});

test("emits nightly build info in the same shape as tagged release info", () => {
  const version = "0.21.4-nightly.20261216.1";
  const tag = nightlyReleaseTag(version);
  assert.equal(tag, `v${version}`);
  assert.equal(isNightlyReleaseTag(tag), true);
  assert.equal(isNightlyReleaseTag(version), false);
  assert.equal(isNightlyReleaseTag("v0.21.4"), false);
  assert.equal(isNightlyReleaseTag("v0.21.4-beta.1"), false);

  const info = getNightlyBuildInfo(version);
  assert.deepEqual(info, {
    sourceTag: tag,
    releaseTag: tag,
    version,
    baseVersion: "0.21.4",
    prerelease: "nightly.20261216.1",
    isPrerelease: true,
    isBeta: false,
    betaNumber: null,
    releaseType: "prerelease",
    releaseChannel: "nightly",
    isSmokeTag: false,
  });
  assert.deepEqual(
    Object.keys(info).sort(),
    Object.keys(getReleaseInfoFromSourceTag("v0.21.4")).sort(),
  );
  assert.throws(() => getNightlyBuildInfo("0.21.4"), /not a Nightly version/);
  assert.throws(() => getNightlyBuildInfo("0.21.4-beta.1"), /not a Nightly version/);
  assert.throws(
    () => getNightlyBuildInfo("0.21.4-nightly.20261216.0"),
    /Unsupported release version/,
  );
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

const ignoredPackageDirs = new Set([
  "node_modules",
  ".git",
  ".dev",
  ".artifacts",
  "dist",
  "build",
  ".expo",
  ".next",
  "out",
  "target",
  ".cache",
  "release",
]);

const pinnedReleaseTarballUrl =
  /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/#?\s]+\/[^/#?\s]+\.tgz$/;
const approvedZodAotTarballUrl =
  "https://github.com/getpaseo/zod-aot/releases/download/v0.21.9-paseo.1/zod-aot-0.21.9-paseo.1.tgz";

function findPackageManifests(dir, results = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (ignoredPackageDirs.has(entry.name)) continue;
      findPackageManifests(path.join(dir, entry.name), results);
    } else if (entry.isFile() && entry.name === "package.json") {
      results.push(path.join(dir, entry.name));
    }
  }
  return results;
}

function isAllowedDependencySpec({
  relativePath,
  section,
  manifest,
  name,
  version,
  workspacePackagesByName,
}) {
  if (exactVersion.test(version)) {
    return true;
  }

  // Unpublished internal workspaces reference sibling workspace packages via "*".
  // Published @getpaseo/* packages must keep exact versions for standalone npm install.
  const isPublished = PUBLISH_WORKSPACES.includes(manifest.name);
  if (!isPublished && manifest.private === true && workspacePackagesByName.has(name)) {
    if (version === "*") {
      return true;
    }
    if (relativePath.startsWith("plugin-examples/") && version.startsWith("file:")) {
      const targetDir = path.resolve(
        repoRoot,
        path.dirname(relativePath),
        version.slice("file:".length),
      );
      return targetDir === workspacePackagesByName.get(name);
    }
  }

  // packages/app/gpui consumes exact immutable release tarballs for react-native-gpui/reanimated forks.
  if (relativePath === "packages/app/gpui/package.json" && pinnedReleaseTarballUrl.test(version)) {
    return true;
  }

  // Temporary fork pin for zod-aot devDependency until upstream PRs #330-#332 ship.
  if (
    relativePath === "packages/protocol/package.json" &&
    section === "devDependencies" &&
    name === "zod-aot" &&
    version === approvedZodAotTarballUrl
  ) {
    return true;
  }

  return false;
}

function collectOverrideEntries(overrides, prefix = "", results = []) {
  for (const [key, value] of Object.entries(overrides ?? {})) {
    const label = prefix ? `${prefix} > ${key}` : key;
    if (typeof value === "string") {
      results.push({ label, version: value });
    } else if (value && typeof value === "object") {
      collectOverrideEntries(value, label, results);
    }
  }
  return results;
}

test("repo .npmrc enforces save-exact=true", () => {
  const npmrcPath = path.join(repoRoot, ".npmrc");
  assert.equal(existsSync(npmrcPath), true, "root .npmrc must exist");
  const lines = readFileSync(npmrcPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith(";"));
  assert.ok(lines.includes("save-exact=true"), ".npmrc must contain save-exact=true");
});

test("all root, workspace, and package dependencies use exact pinned versions", () => {
  const rootManifest = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const workspaceDirs = Array.isArray(rootManifest.workspaces) ? rootManifest.workspaces : [];
  const workspacePackagesByName = new Map();
  for (const workspaceDir of workspaceDirs) {
    const manifestPath = path.join(repoRoot, workspaceDir, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    workspacePackagesByName.set(manifest.name, path.join(repoRoot, workspaceDir));
  }

  const manifestPaths = findPackageManifests(repoRoot).sort();
  const relativePaths = new Set(
    manifestPaths.map((manifestPath) =>
      path.relative(repoRoot, manifestPath).split(path.sep).join("/"),
    ),
  );

  assert.ok(relativePaths.has("package.json"), "root package.json must be checked");
  for (const workspaceDir of workspaceDirs) {
    assert.ok(
      relativePaths.has(`${workspaceDir}/package.json`),
      `workspace ${workspaceDir}/package.json must be checked`,
    );
  }

  const violations = [];
  for (const manifestPath of manifestPaths) {
    const relativePath = path.relative(repoRoot, manifestPath).split(path.sep).join("/");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        if (
          !isAllowedDependencySpec({
            relativePath,
            section,
            manifest,
            name,
            version,
            workspacePackagesByName,
          })
        ) {
          violations.push(`${relativePath} ${section}: ${name}@${version}`);
        }
      }
    }
    for (const { label, version } of collectOverrideEntries(manifest.overrides)) {
      if (!exactVersion.test(version)) {
        violations.push(`${relativePath} overrides: ${label}@${version}`);
      }
    }
  }

  assert.deepEqual(violations, []);
});

test("exact pin policy rejects floating ranges and external wildcards while allowing internal workspace links", () => {
  const workspacePackagesByName = new Map([
    ["@getpaseo/plugin", path.join(repoRoot, "packages/plugin")],
    [
      "react-native-enriched-markdown",
      path.join(repoRoot, "packages/react-native-enriched-markdown"),
    ],
  ]);

  assert.equal(
    isAllowedDependencySpec({
      relativePath: "packages/app/package.json",
      manifest: { name: "@getpaseo/app", private: true },
      name: "@getpaseo/plugin",
      version: "*",
      workspacePackagesByName,
    }),
    true,
  );
  assert.equal(
    isAllowedDependencySpec({
      relativePath: "packages/app/package.json",
      manifest: { name: "@getpaseo/app", private: true },
      name: "react-native-enriched-markdown",
      version: "*",
      workspacePackagesByName,
    }),
    true,
  );
  assert.equal(
    isAllowedDependencySpec({
      relativePath: "packages/server/package.json",
      manifest: { name: "@getpaseo/server" },
      name: "@getpaseo/plugin",
      version: "*",
      workspacePackagesByName,
    }),
    false,
  );
  for (const badVersion of ["^1.2.3", "~1.2.3", "*", ">=1.2.3", "latest", "github:foo/bar#main"]) {
    assert.equal(
      isAllowedDependencySpec({
        relativePath: "packages/app/package.json",
        manifest: { name: "@getpaseo/app", private: true },
        name: "zod",
        version: badVersion,
        workspacePackagesByName,
      }),
      false,
      badVersion,
    );
  }
});
