// Exercises scripts/nightly-publish.mjs directly through its public interface
// with an injected fake `gh` runner, covering partial failure, rollback, Linux
// unversioned AppImage ordering, Windows combined installer globs, and retries.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { publishNightlyRelease } from "./nightly-publish.mjs";
import { NIGHTLY_RELEASE_TAG, platformHead } from "./nightly-release.mjs";

const VERSION = "0.21.4-nightly.20261215.1";
const PREVIOUS = "0.21.4-nightly.20261214.1";
const REPO = "getpaseo/paseo";

function entry(version, day, platforms) {
  return {
    version,
    commit: String(day).repeat(40).slice(0, 40),
    createdAt: `2026-12-${day}T05:00:00.000Z`,
    stable: { version: "0.21.3", tag: "v0.21.3" },
    previous: null,
    notes: { sinceNightly: null, sinceStable: [] },
    platforms: Object.fromEntries(
      platforms.map((platform) => [platform, { availableAt: `2026-12-${day}T06:00:00.000Z` }]),
    ),
  };
}

function artifactsFor(version) {
  return {
    "desktop-macos-arm64": [
      `Paseo-${version}-arm64.dmg`,
      `Paseo-${version}-arm64.zip`,
      "nightly-mac.yml",
    ],
    "desktop-macos-x64": [
      `Paseo-${version}-x64.dmg`,
      `Paseo-${version}-x64.zip`,
      "nightly-mac.yml",
    ],
    "desktop-windows": [
      `Paseo-Setup-${version}.exe`,
      `Paseo-Setup-${version}.exe.blockmap`,
      `Paseo-Setup-${version}-x64.exe`,
      `Paseo-Setup-${version}-arm64.exe`,
      "nightly.yml",
    ],
    "desktop-linux": [
      `Paseo-${version}-x86_64.AppImage`,
      `Paseo-${version}-amd64.deb`,
      "nightly-linux.yml",
    ],
  };
}

function argAfter(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

async function runPublish({
  version = VERSION,
  record,
  platforms,
  desktopRunId = "42",
  androidRunId = "",
  iosResultJson = "",
  npmResult = "success",
  failUpload,
  artifacts = artifactsFor(version),
  existingAssets = [],
}) {
  const workDir = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-"));
  const actions = [];
  const warnings = [];
  let publishedRecord = null;
  let editedNotes = "";
  const releaseAssets = new Set(existingAssets);

  try {
    const runGh = (args) => {
      const subcommand = `${args[0]} ${args[1]}`;
      if (subcommand === "release download") {
        assert.equal(args[2], NIGHTLY_RELEASE_TAG);
        const dir = argAfter(args, "--dir");
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, "nightly.json"),
          JSON.stringify({ schemaVersion: 1, nightlies: record }),
        );
        return { status: 0, stdout: "", stderr: "" };
      }

      if (subcommand === "run download") {
        const name = argAfter(args, "--name");
        const dir = argAfter(args, "--dir");
        const files = artifacts[name];
        if (!files) {
          return { status: 1, stdout: "", stderr: `missing ${name}` };
        }
        mkdirSync(dir, { recursive: true });
        for (const file of files) {
          writeFileSync(path.join(dir, file), `${name}/${file}`);
        }
        return { status: 0, stdout: "", stderr: "" };
      }

      if (subcommand === "release upload") {
        assert.equal(args[2], NIGHTLY_RELEASE_TAG);
        const filePath = args[3];
        const relativePath = path.relative(workDir, filePath).split(path.sep).join("/");
        if (failUpload && relativePath.includes(failUpload)) {
          return { status: 1, stdout: "", stderr: `simulated failure for ${relativePath}` };
        }
        const name = path.basename(filePath);
        actions.push(name);
        releaseAssets.add(name);
        if (name === "nightly.json") {
          publishedRecord = JSON.parse(readFileSync(filePath, "utf8"));
        }
        return { status: 0, stdout: "", stderr: "" };
      }

      if (subcommand === "release delete-asset") {
        assert.equal(args[2], NIGHTLY_RELEASE_TAG);
        const name = args[3];
        actions.push(`delete ${name}`);
        releaseAssets.delete(name);
        return { status: 0, stdout: "", stderr: "" };
      }

      if (subcommand === "release edit") {
        assert.equal(args[2], NIGHTLY_RELEASE_TAG);
        editedNotes = readFileSync(argAfter(args, "--notes-file"), "utf8");
        return { status: 0, stdout: "", stderr: "" };
      }

      if (subcommand === "release view") {
        assert.equal(args[2], NIGHTLY_RELEASE_TAG);
        return { status: 0, stdout: `${[...releaseAssets].join("\n")}\n`, stderr: "" };
      }

      throw new Error(`Unexpected gh invocation: ${args.join(" ")}`);
    };

    await publishNightlyRelease(
      {
        repo: REPO,
        tag: NIGHTLY_RELEASE_TAG,
        version,
        platforms,
        desktopRunId,
        androidRunId,
        iosResultJson,
        npmResult,
        workDir,
      },
      {
        runGh,
        // Avoid js-yaml so contract tests run without `npm ci`.
        mergeMacManifest: (arm64Path, _x64Path, outputPath) => {
          copyFileSync(arm64Path, outputPath);
        },
        sleep: async () => {},
        now: () => new Date("2026-12-15T06:00:00.000Z"),
        log: () => {},
        warn: (message) => warnings.push(message),
        uploadAttempts: 1,
        uploadBackoffMs: 0,
      },
    );

    const headOf = (platform) => platformHead(publishedRecord, platform)?.version ?? null;
    return { actions, warnings, publishedRecord, editedNotes, headOf };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

test("a platform that fails to publish keeps its previous Nightly while the others publish", async () => {
  const result = await runPublish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "macos windows linux npm",
    failUpload: "manifests/nightly.yml",
  });

  assert.equal(result.headOf("macos"), VERSION);
  assert.equal(result.headOf("windows"), PREVIOUS, "Windows keeps the Nightly its feed offers");
  assert.equal(result.headOf("linux"), VERSION);
  assert.equal(result.headOf("npm"), VERSION);
  assert.ok(result.actions.includes("nightly-mac.yml"));
  assert.ok(result.actions.includes("nightly-linux.yml"));
  // The record is saved after each platform, before the next one can fail.
  assert.ok(result.actions.indexOf("nightly.json") < result.actions.indexOf("nightly-linux.yml"));
  // Failed upload stderr is surfaced rather than swallowed.
  assert.ok(
    result.warnings.some((warning) =>
      warning.includes("simulated failure for manifests/nightly.yml"),
    ),
  );
});

test("the newest Linux Nightly is also published under one unversioned name with its checksum", async () => {
  const result = await runPublish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "macos windows linux npm",
  });

  assert.ok(result.actions.includes(`Paseo-${VERSION}-x86_64.AppImage`));
  assert.ok(result.actions.includes(`SHA256SUMS-${VERSION}-linux.txt`));
  // The feed moves first. The old checksum goes before the new copy, and the new
  // checksum follows it, so the release never pairs one build with another's checksum.
  const order = [
    "nightly-linux.yml",
    "delete SHA256SUMS-nightly-linux.txt",
    "Paseo-nightly-x86_64.AppImage",
    "SHA256SUMS-nightly-linux.txt",
  ].map((action) => result.actions.indexOf(action));
  assert.ok(
    order.every((index) => index >= 0),
    `missing action in ${result.actions}`,
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
});

test("a Linux feed that fails to publish leaves the Linux download on the previous Nightly", async () => {
  const result = await runPublish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "linux",
    npmResult: "skipped",
    failUpload: "manifests/nightly-linux.yml",
  });

  assert.equal(result.headOf("linux"), PREVIOUS);
  assert.ok(!result.actions.includes("Paseo-nightly-x86_64.AppImage"));
  assert.ok(!result.actions.some((action) => action.includes("SHA256SUMS-nightly-linux")));
});

test("Windows publishes the combined installer its manifest points to", async () => {
  const result = await runPublish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "windows",
    npmResult: "skipped",
  });

  assert.ok(result.actions.includes(`Paseo-Setup-${VERSION}.exe`));
  assert.ok(result.actions.includes(`Paseo-Setup-${VERSION}.exe.blockmap`));
  assert.ok(result.actions.includes(`Paseo-Setup-${VERSION}-x64.exe`));
  assert.ok(result.actions.includes(`Paseo-Setup-${VERSION}-arm64.exe`));
  assert.ok(result.actions.includes(`SHA256SUMS-${VERSION}-windows.txt`));
  assert.ok(result.actions.includes("nightly.yml"));
});

test("a retry publishes only the platforms its Nightly is missing and leaves live files alone", async () => {
  const result = await runPublish({
    record: [
      entry(VERSION, 15, ["macos", "linux", "npm"]),
      entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"]),
    ],
    platforms: "windows",
    npmResult: "skipped",
  });

  assert.equal(result.headOf("windows"), VERSION);
  const touched = result.actions.filter(
    (action) =>
      action.includes("x86_64") ||
      action.endsWith(".dmg") ||
      action.endsWith(".zip") ||
      action === "nightly-mac.yml" ||
      action === "nightly-linux.yml",
  );
  assert.deepEqual(touched, []);
});

test("a late retry of an older Nightly uploads its installers without replacing a newer feed", async () => {
  const result = await runPublish({
    version: PREVIOUS,
    record: [
      entry(VERSION, 15, ["macos", "windows", "linux", "npm"]),
      entry(PREVIOUS, 14, ["macos", "windows", "npm"]),
    ],
    platforms: "linux",
    npmResult: "skipped",
  });

  assert.equal(result.headOf("linux"), VERSION);
  assert.ok(result.actions.includes(`Paseo-${PREVIOUS}-x86_64.AppImage`));
  assert.ok(!result.actions.includes("nightly-linux.yml"));
  assert.ok(!result.actions.includes("Paseo-nightly-x86_64.AppImage"));
  const previousEntry = result.publishedRecord.nightlies.find(
    (nightly) => nightly.version === PREVIOUS,
  );
  assert.ok(previousEntry.platforms.linux);
});

test("refuses to publish to any release tag other than the rolling Nightly tag", async () => {
  await assert.rejects(
    publishNightlyRelease(
      {
        repo: REPO,
        tag: "v0.21.4",
        version: VERSION,
        platforms: "linux",
      },
      { runGh: () => ({ status: 0, stdout: "", stderr: "" }) },
    ),
    /Refusing to publish Nightly assets/,
  );
});

test("skips macOS when one architecture artifact is missing and keeps publishing other platforms", async () => {
  const partialArtifacts = artifactsFor(VERSION);
  delete partialArtifacts["desktop-macos-x64"];

  const result = await runPublish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "macos windows linux npm",
    artifacts: partialArtifacts,
  });

  assert.equal(result.headOf("macos"), PREVIOUS);
  assert.equal(result.headOf("windows"), VERSION);
  assert.equal(result.headOf("linux"), VERSION);
  assert.equal(result.headOf("npm"), VERSION);
  assert.ok(!result.actions.includes("nightly-mac.yml"));
});

test("failed Linux unversioned AppImage upload does not publish a mismatched checksum", async () => {
  const result = await runPublish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "linux",
    npmResult: "skipped",
    failUpload: "download/Paseo-nightly-x86_64.AppImage",
  });

  assert.equal(result.headOf("linux"), VERSION);
  assert.ok(result.actions.includes("nightly-linux.yml"));
  assert.ok(result.actions.includes("delete SHA256SUMS-nightly-linux.txt"));
  assert.ok(!result.actions.includes("SHA256SUMS-nightly-linux.txt"));
  assert.ok(result.warnings.some((warning) => warning.includes("Linux download still serves")));
});

test("an npm-only retry records npm without downloading desktop artifacts", async () => {
  const result = await runPublish({
    record: [
      entry(VERSION, 15, ["macos", "windows", "linux"]),
      entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"]),
    ],
    platforms: "npm",
    desktopRunId: "",
    npmResult: "success",
  });

  assert.equal(result.headOf("npm"), VERSION);
  assert.deepEqual(result.actions, ["nightly.json"]);
});

test("publishes Android APK and checksum and records available iOS TestFlight metadata", async () => {
  const result = await runPublish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "macos windows linux npm android ios",
    androidRunId: "77",
    iosResultJson: JSON.stringify({
      status: "available",
      appVersion: "0.999.0",
      buildNumber: "2026121501",
      approvedBuilds: ["2026121501"],
    }),
    artifacts: {
      ...artifactsFor(VERSION),
      "android-nightly-apk": [`Paseo-${VERSION}-android.apk`],
    },
  });

  assert.equal(result.headOf("android"), VERSION);
  assert.equal(result.headOf("ios"), VERSION);
  assert.ok(result.actions.includes(`Paseo-${VERSION}-android.apk`));
  assert.ok(result.actions.includes(`SHA256SUMS-${VERSION}-android.txt`));
  const newest = result.publishedRecord.nightlies[0];
  assert.deepEqual(newest.platforms.ios, {
    availableAt: "2026-12-15T06:00:00.000Z",
    appVersion: "0.999.0",
    buildNumber: "2026121501",
  });
  assert.match(result.editedNotes, /\| Android \| 0\.21\.4-nightly\.20261215\.1 \|/);
  assert.match(result.editedNotes, /\| iOS \| 0\.21\.4-nightly\.20261215\.1 \|/);
});

test("records pendingPlatforms.ios with zero exposure and backfills it on a later run", async () => {
  const first = await runPublish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "linux ios",
    desktopRunId: "42",
    npmResult: "skipped",
    iosResultJson: JSON.stringify({
      status: "pending_review",
      appVersion: "0.999.0",
      buildNumber: "2026121501",
      approvedBuilds: [],
    }),
  });

  assert.equal(first.headOf("linux"), VERSION);
  assert.equal(first.headOf("ios"), null);
  assert.equal(first.publishedRecord.nightlies[0].platforms.ios, undefined);
  assert.deepEqual(first.publishedRecord.nightlies[0].pendingPlatforms.ios, {
    appVersion: "0.999.0",
    buildNumber: "2026121501",
    submittedAt: "2026-12-15T06:00:00.000Z",
  });
  assert.doesNotMatch(first.editedNotes, /\| iOS \|/);

  // Next day's run skips building iOS because another review is in flight, but backfills build 2026121501.
  const NEXT = "0.21.4-nightly.20261216.1";
  const second = await runPublish({
    version: NEXT,
    record: [entry(NEXT, 16, []), ...first.publishedRecord.nightlies],
    platforms: "ios",
    desktopRunId: "",
    npmResult: "skipped",
    iosResultJson: JSON.stringify({
      status: "skipped_pending_review",
      appVersion: "0.999.0",
      approvedBuilds: ["2026121501"],
    }),
  });

  assert.equal(second.headOf("ios"), VERSION);
  const backfilledEntry = second.publishedRecord.nightlies.find((n) => n.version === VERSION);
  assert.deepEqual(backfilledEntry.platforms.ios, {
    availableAt: "2026-12-15T06:00:00.000Z",
    appVersion: "0.999.0",
    buildNumber: "2026121501",
  });
  assert.equal(backfilledEntry.pendingPlatforms, undefined);
  assert.equal(second.publishedRecord.nightlies[0].platforms.ios, undefined);
});

test("isolates Android and iOS failures so desktop and npm still publish cleanly", async () => {
  const result = await runPublish({
    record: [
      entry(VERSION, 15, []),
      entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm", "android"]),
    ],
    platforms: "macos windows linux npm android ios",
    androidRunId: "88",
    iosResultJson: "{not-json",
    artifacts: artifactsFor(VERSION), // android-nightly-apk missing
  });

  assert.equal(result.headOf("macos"), VERSION);
  assert.equal(result.headOf("windows"), VERSION);
  assert.equal(result.headOf("linux"), VERSION);
  assert.equal(result.headOf("npm"), VERSION);
  assert.equal(result.headOf("android"), PREVIOUS);
  assert.equal(result.headOf("ios"), null);
  assert.ok(result.warnings.some((w) => w.includes("android-nightly-apk")));
  assert.ok(result.warnings.some((w) => w.includes("Failed to parse iOS Nightly result JSON")));
});

test("backfill-only publish promotes pending iOS builds on quiet days and is a no-op when still pending", async () => {
  const pendingEntry = {
    ...entry(VERSION, 15, ["macos", "windows", "linux", "npm"]),
    pendingPlatforms: {
      ios: {
        appVersion: "0.999.0",
        buildNumber: "2026121501",
        submittedAt: "2026-12-15T05:30:00.000Z",
      },
    },
  };

  // Still pending: no upload or release edit happens.
  const unchanged = await runPublish({
    version: "",
    record: [pendingEntry],
    platforms: "",
    desktopRunId: "",
    npmResult: "skipped",
    iosResultJson: JSON.stringify({
      status: "skipped_pending_review",
      appVersion: "0.999.0",
      approvedBuilds: [],
    }),
  });
  assert.deepEqual(unchanged.actions, []);
  assert.equal(unchanged.editedNotes, "");

  // Approved: backfills platforms.ios, clears pendingPlatforms, uploads nightly.json, and updates notes.
  const promoted = await runPublish({
    version: "",
    record: [pendingEntry],
    platforms: "",
    desktopRunId: "",
    npmResult: "skipped",
    iosResultJson: JSON.stringify({
      status: "checked",
      appVersion: "0.999.0",
      approvedBuilds: ["2026121501"],
    }),
  });
  assert.equal(promoted.headOf("ios"), VERSION);
  assert.deepEqual(promoted.actions, ["nightly.json"]);
  assert.equal(promoted.publishedRecord.nightlies[0].pendingPlatforms, undefined);
  assert.match(promoted.editedNotes, /\| iOS \| 0\.21\.4-nightly\.20261215\.1 \|/);

  // Rejected or expired pending build clears pendingPlatforms.ios without marking iOS available.
  const cleared = await runPublish({
    version: "",
    record: [pendingEntry],
    platforms: "",
    desktopRunId: "",
    npmResult: "skipped",
    iosResultJson: JSON.stringify({
      status: "checked",
      appVersion: "0.999.0",
      approvedBuilds: [],
      terminalBuilds: ["2026121501"],
    }),
  });
  assert.equal(cleared.headOf("ios"), null);
  assert.deepEqual(cleared.actions, ["nightly.json"]);
  assert.equal(cleared.publishedRecord.nightlies[0].pendingPlatforms, undefined);
});

test("nightly-publish preserves existing GPUI experimental assets and renders the warning once regardless of GPUI asset presence", async () => {
  const gpuiAssets = [
    `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${VERSION}.dmg`,
    `Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-${VERSION}.tar.gz`,
    `Paseo-GPUI-NATIVE-EXPERIMENTAL-SHA256SUMS-${VERSION}.txt`,
    `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${PREVIOUS}.dmg`,
  ];

  const withoutGpui = await runPublish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "macos windows linux npm",
    existingAssets: [],
  });
  const withGpui = await runPublish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "macos windows linux npm",
    existingAssets: gpuiAssets,
  });

  assert.equal(withGpui.editedNotes, withoutGpui.editedNotes);
  assert.equal(
    withGpui.editedNotes.split("### ⚠️ GPUI Native — NATIVE-EXPERIMENTAL").length - 1,
    1,
  );
  assert.equal(
    withGpui.actions.some((action) => action.startsWith("delete Paseo-GPUI-NATIVE-EXPERIMENTAL-")),
    false,
  );
  assert.deepEqual(withGpui.publishedRecord, withoutGpui.publishedRecord);
  assert.equal(withGpui.publishedRecord.schemaVersion, 1);
  assert.equal(withGpui.publishedRecord.nightlies[0].platforms.gpui, undefined);
});
