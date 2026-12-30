import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  appendRustflag,
  buildDogfoodBuildEnv,
  buildDogfoodManifest,
  dogfoodShortSha,
  installMacosDogfoodSymbols,
  packDogfoodSymbolsArchive,
  parseDwarfdumpUuid,
  planDsymPruning,
} from "./gpui.mjs";

const SAMPLE_SHA = "0123456789abcdef0123456789abcdef01234567";
const SAMPLE_UUID = "A1B2C3D4-E5F6-7890-ABCD-EF0123456789";

function createFakeDsym(rootDir, name = "react-native-gpui-paseo-gpui.dSYM") {
  const dwarfDir = path.join(rootDir, name, "Contents", "Resources", "DWARF");
  mkdirSync(dwarfDir, { recursive: true });
  writeFileSync(path.join(dwarfDir, "react-native-gpui-paseo-gpui"), "fake-dwarf-bytes");
  return path.join(rootDir, name);
}

test("appendRustflag appends cleanly and avoids duplicating an active setting", () => {
  assert.equal(
    appendRustflag(undefined, "-C force-frame-pointers=yes"),
    "-C force-frame-pointers=yes",
  );
  assert.equal(appendRustflag("  ", "-C force-frame-pointers=yes"), "-C force-frame-pointers=yes");
  assert.equal(
    appendRustflag("-C target-cpu=apple-m1", "-C force-frame-pointers=yes"),
    "-C target-cpu=apple-m1 -C force-frame-pointers=yes",
  );
  assert.equal(
    appendRustflag("-C force-frame-pointers=yes", "-C force-frame-pointers=yes"),
    "-C force-frame-pointers=yes",
  );
  assert.equal(
    appendRustflag("-Cforce-frame-pointers=yes -C opt-level=3", "-C force-frame-pointers=yes"),
    "-Cforce-frame-pointers=yes -C opt-level=3",
  );
  assert.equal(
    appendRustflag("-C force-frame-pointers=no", "-C force-frame-pointers=yes"),
    "-C force-frame-pointers=no -C force-frame-pointers=yes",
  );
  assert.equal(
    appendRustflag(
      "-C force-frame-pointers=yes -C force-frame-pointers=no",
      "-C force-frame-pointers=yes",
    ),
    "-C force-frame-pointers=yes -C force-frame-pointers=no -C force-frame-pointers=yes",
  );
});

test("buildDogfoodBuildEnv sets RN_GPUI_KEEP_SYMBOLS, appends frame pointers, and preserves target dir", () => {
  const result = buildDogfoodBuildEnv({
    env: {
      RUSTFLAGS: "-C link-arg=-Wl,-dead_strip",
      CARGO_BUILD_JOBS: "8",
      EXPO_PUBLIC_LOCAL_DAEMON: "localhost:6767",
    },
    targetDir: "/tmp/shared-target",
    deploymentTarget: "15.0",
  });

  assert.equal(result.RN_GPUI_KEEP_SYMBOLS, "1");
  assert.equal(result.RUSTFLAGS, "-C link-arg=-Wl,-dead_strip -C force-frame-pointers=yes");
  assert.equal(result.CARGO_TARGET_DIR, "/tmp/shared-target");
  assert.equal(result.MACOSX_DEPLOYMENT_TARGET, "15.0");
  assert.equal(result.CARGO_BUILD_JOBS, "8");
  assert.equal(result.PASEO_RENDERER, "gpui");
  assert.equal(result.EXPO_PUBLIC_LOCAL_DAEMON, "localhost:6767");
});

test("parseDwarfdumpUuid selects preferred architecture UUID and rejects missing output", () => {
  const multiArch = [
    `UUID: 11111111-2222-3333-4444-555555555555 (x86_64) /tmp/app.dSYM/Contents/Resources/DWARF/app`,
    `UUID: ${SAMPLE_UUID} (arm64) /tmp/app.dSYM/Contents/Resources/DWARF/app`,
  ].join("\n");
  assert.equal(parseDwarfdumpUuid(multiArch, "arm64"), SAMPLE_UUID);
  assert.equal(parseDwarfdumpUuid(multiArch, "x86_64"), "11111111-2222-3333-4444-555555555555");
  assert.equal(
    parseDwarfdumpUuid(`UUID: ${SAMPLE_UUID.toLowerCase()} (arm64e) /tmp/app`),
    SAMPLE_UUID,
  );
  assert.throws(() => parseDwarfdumpUuid("no uuid here"), /dwarfdump/i);
});

test("dogfoodShortSha and buildDogfoodManifest validate and shape manifest fields", () => {
  assert.equal(dogfoodShortSha(SAMPLE_SHA), "0123456789");
  assert.throws(() => dogfoodShortSha("../escape"), /Invalid git SHA/);
  assert.throws(() => dogfoodShortSha("abc"), /Invalid git SHA/);

  const manifest = buildDogfoodManifest({
    sha: SAMPLE_SHA,
    version: "0.23.1",
    binaryUuid: SAMPLE_UUID,
    createdAt: "2026-12-30T10:00:00.000Z",
  });
  assert.deepEqual(manifest, {
    sha: SAMPLE_SHA,
    version: "0.23.1",
    binaryUuid: SAMPLE_UUID,
    createdAt: "2026-12-30T10:00:00.000Z",
  });
  assert.throws(
    () =>
      buildDogfoodManifest({
        sha: SAMPLE_SHA,
        version: "0.0.0",
        binaryUuid: SAMPLE_UUID,
        createdAt: "2026-12-30T10:00:00.000Z",
      }),
    /0\.0\.0/,
  );
  assert.throws(
    () =>
      buildDogfoodManifest({
        sha: SAMPLE_SHA,
        version: "0.23.1",
        binaryUuid: "not-a-uuid",
        createdAt: "2026-12-30T10:00:00.000Z",
      }),
    /binaryUuid/,
  );
});

test("packDogfoodSymbolsArchive writes tarball with dSYM, source map, and build-manifest.json", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-symbols-pack-"));
  try {
    const dsymPath = createFakeDsym(tempDir);
    const sourceMapPath = path.join(tempDir, "paseo.bundle.map");
    writeFileSync(sourceMapPath, JSON.stringify({ version: 3, sources: ["index.js"] }));
    const outDir = path.join(tempDir, "dist");
    const manifest = buildDogfoodManifest({
      sha: SAMPLE_SHA,
      version: "0.23.1",
      binaryUuid: SAMPLE_UUID,
      createdAt: "2026-12-30T10:00:00.000Z",
    });

    const archivePath = packDogfoodSymbolsArchive({ dsymPath, sourceMapPath, manifest, outDir });
    assert.equal(path.basename(archivePath), "Paseo-GPUI-dogfood-symbols-0123456789.tar.gz");
    assert.ok(existsSync(archivePath));

    const extractDir = path.join(tempDir, "extracted");
    mkdirSync(extractDir, { recursive: true });
    execFileSync("tar", ["-xzf", archivePath, "-C", extractDir]);

    assert.equal(
      readFileSync(
        path.join(
          extractDir,
          "react-native-gpui-paseo-gpui.dSYM/Contents/Resources/DWARF/react-native-gpui-paseo-gpui",
        ),
        "utf8",
      ),
      "fake-dwarf-bytes",
    );
    assert.deepEqual(JSON.parse(readFileSync(path.join(extractDir, "paseo.bundle.map"), "utf8")), {
      version: 3,
      sources: ["index.js"],
    });
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(extractDir, "build-manifest.json"), "utf8")),
      manifest,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("planDsymPruning keeps newest N hex SHA dirs and ignores non-SHA entries", () => {
  const entries = [
    { name: "aaaaaaa111", mtimeMs: 1000 },
    { name: "bbbbbbb222", mtimeMs: 4000 },
    { name: "ccccccc333", mtimeMs: 2000 },
    { name: "ddddddd444", mtimeMs: 3000 },
    { name: "notes", mtimeMs: 500 },
    { name: ".staging-123", mtimeMs: 100 },
  ];
  assert.deepEqual(planDsymPruning(entries, 3), ["aaaaaaa111"]);
  assert.deepEqual(planDsymPruning(entries, 2), ["ccccccc333", "aaaaaaa111"]);
});

test("installMacosDogfoodSymbols extracts into dSYMs/<short-sha>, invokes mdimport, and prunes beyond latest 3", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-symbols-install-"));
  try {
    const dsymsRoot = path.join(tempDir, "Developer/Paseo/dSYMs");
    mkdirSync(dsymsRoot, { recursive: true });

    // Seed 3 older SHA dirs and one unrelated directory that must never be pruned.
    const oldDirs = [
      { name: "1111111111", sec: 1000 },
      { name: "2222222222", sec: 2000 },
      { name: "3333333333", sec: 3000 },
    ];
    for (const { name, sec } of oldDirs) {
      const dir = path.join(dsymsRoot, name);
      mkdirSync(dir, { recursive: true });
      utimesSync(dir, sec, sec);
    }
    const unrelatedDir = path.join(dsymsRoot, "keep-me");
    mkdirSync(unrelatedDir, { recursive: true });
    utimesSync(unrelatedDir, 100, 100);

    const sourceDir = path.join(tempDir, "src");
    const dsymPath = createFakeDsym(sourceDir);
    const sourceMapPath = path.join(sourceDir, "paseo.bundle.map");
    writeFileSync(sourceMapPath, "{}");
    const manifest = buildDogfoodManifest({
      sha: SAMPLE_SHA,
      version: "0.23.1",
      binaryUuid: SAMPLE_UUID,
      createdAt: "2026-12-30T10:00:00.000Z",
    });
    const archivePath = packDogfoodSymbolsArchive({
      dsymPath,
      sourceMapPath,
      manifest,
      outDir: path.join(tempDir, "archives"),
    });

    const mdimportCalls = [];
    const result = installMacosDogfoodSymbols(archivePath, {
      dsymsRoot,
      keep: 3,
      runMdimport: (target) => mdimportCalls.push(target),
    });

    const expectedDest = path.join(dsymsRoot, "0123456789");
    assert.equal(result.shortSha, "0123456789");
    assert.equal(result.destDir, expectedDest);
    assert.deepEqual(mdimportCalls, [expectedDest]);
    assert.deepEqual(result.pruned, ["1111111111"]);

    assert.ok(existsSync(path.join(expectedDest, "react-native-gpui-paseo-gpui.dSYM")));
    assert.ok(existsSync(path.join(expectedDest, "paseo.bundle.map")));
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(expectedDest, "build-manifest.json"), "utf8")),
      manifest,
    );
    assert.equal(existsSync(path.join(dsymsRoot, "1111111111")), false);
    assert.equal(existsSync(path.join(dsymsRoot, "2222222222")), true);
    assert.equal(existsSync(path.join(dsymsRoot, "3333333333")), true);
    assert.equal(existsSync(unrelatedDir), true);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("installMacosDogfoodSymbols rejects an archive with an invalid manifest SHA", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-symbols-bad-"));
  try {
    const stage = path.join(tempDir, "stage");
    createFakeDsym(stage);
    writeFileSync(path.join(stage, "paseo.bundle.map"), "{}");
    writeFileSync(
      path.join(stage, "build-manifest.json"),
      JSON.stringify({
        sha: "../../evil",
        version: "0.23.1",
        binaryUuid: SAMPLE_UUID,
        createdAt: "2026-12-30T10:00:00.000Z",
      }),
    );
    const badArchive = path.join(tempDir, "bad.tar.gz");
    execFileSync("tar", [
      "-czf",
      badArchive,
      "-C",
      stage,
      "react-native-gpui-paseo-gpui.dSYM",
      "paseo.bundle.map",
      "build-manifest.json",
    ]);

    assert.throws(
      () =>
        installMacosDogfoodSymbols(badArchive, {
          dsymsRoot: path.join(tempDir, "dSYMs"),
          runMdimport: () => {},
        }),
      /Invalid git SHA/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
