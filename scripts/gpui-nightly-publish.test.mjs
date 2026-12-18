import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  checkGpuiNightlyEligibility,
  defaultHashRemoteAsset,
  gpuiNightlyAssetNames,
  listPrunedGpuiAssets,
  parseGpuiNightlyAssetVersion,
  publishGpuiNightly,
  stageGpuiNightlyAssets,
} from "./gpui-nightly-publish.mjs";
import { NIGHTLY_RELEASE_TAG } from "./nightly-release.mjs";

const REPO = "getpaseo/paseo";
const VERSION = "0.21.7-nightly.20261217.2";
const OLDER_VERSION = "0.21.7-nightly.20261216.1";
const OLDEST_VERSION = "0.21.7-nightly.20261215.1";
const NEWER_VERSION = "0.21.7-nightly.20261218.1";
const COMMIT = "b".repeat(40);
const OTHER_COMMIT = "c".repeat(40);

function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

function makeNightlyState({
  version = VERSION,
  commit = COMMIT,
  createdAt = "2026-12-17T22:00:25.000Z",
  platforms = { linux: { availableAt: "2026-12-17T22:30:00.000Z" } },
  extraEntries = [],
} = {}) {
  return {
    schemaVersion: 1,
    nightlies: [
      {
        version,
        commit,
        createdAt,
        stable: { version: "0.21.6", tag: "v0.21.6" },
        previous: null,
        notes: { sinceNightly: null, sinceStable: [] },
        platforms,
      },
      ...extraEntries,
    ],
  };
}

function createFakeArtifacts({
  dmgContent = Buffer.from("macos-dmg-bytes"),
  zipContent = Buffer.from("macos-zip-bytes"),
  tarContent = Buffer.from("linux-tar-bytes"),
  corruptMacSums = false,
  corruptLinuxSums = false,
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-gpui-artifacts-"));
  const macosDir = path.join(dir, "macos");
  const linuxDir = path.join(dir, "linux");
  const stagedDir = path.join(dir, "staged");
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(linuxDir, { recursive: true });

  writeFileSync(path.join(macosDir, "Paseo-GPUI-experimental-macos-arm64.dmg"), dmgContent);
  writeFileSync(path.join(macosDir, "Paseo-GPUI-experimental-macos-arm64.zip"), zipContent);
  let macHash = sha256Hex(dmgContent);
  if (corruptMacSums) {
    macHash = "0".repeat(64);
  }
  writeFileSync(
    path.join(macosDir, "SHA256SUMS-gpui-experimental-macos-arm64.txt"),
    `${macHash}  Paseo-GPUI-experimental-macos-arm64.dmg\n${sha256Hex(zipContent)}  Paseo-GPUI-experimental-macos-arm64.zip\n`,
  );

  writeFileSync(path.join(linuxDir, "paseo-gpui-experimental-linux-x64.tar.gz"), tarContent);
  let linuxHash = sha256Hex(tarContent);
  if (corruptLinuxSums) {
    linuxHash = "f".repeat(64);
  }
  writeFileSync(
    path.join(linuxDir, "SHA256SUMS-gpui-experimental-linux-x64.txt"),
    `${linuxHash}  paseo-gpui-experimental-linux-x64.tar.gz\n`,
  );

  return {
    dir,
    macosDir,
    linuxDir,
    stagedDir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function createEligibilityRunGh({
  runStatus = 200,
  run = {
    id: 50169137158,
    run_attempt: 1,
    path: ".github/workflows/nightly.yml",
    head_branch: "main",
    event: "schedule",
    head_sha: COMMIT,
    conclusion: "failure", // e.g. iOS failed while publish succeeded
    run_started_at: "2026-12-17T22:00:02.000Z",
    repository: { full_name: REPO },
    head_repository: { full_name: REPO },
  },
  jobs = [
    {
      name: "plan",
      status: "completed",
      conclusion: "success",
      started_at: "2026-12-17T22:00:05.000Z",
      completed_at: "2026-12-17T22:00:40.000Z",
    },
    {
      name: "ios",
      status: "completed",
      conclusion: "failure",
      started_at: "2026-12-17T22:01:00.000Z",
      completed_at: "2026-12-17T22:40:00.000Z",
    },
    {
      name: "publish",
      status: "completed",
      conclusion: "success",
      started_at: "2026-12-17T22:41:00.000Z",
      completed_at: "2026-12-17T22:45:00.000Z",
    },
  ],
  releaseStatus = 200,
  release = {
    id: 999,
    tag_name: NIGHTLY_RELEASE_TAG,
    draft: false,
    prerelease: true,
  },
  state = makeNightlyState(),
} = {}) {
  return (args) => {
    if (args[0] === "api") {
      const endpoint = args[1];
      if (endpoint === `repos/${REPO}/actions/runs/${run.id}`) {
        if (runStatus !== 200) {
          return { status: 1, stdout: "", stderr: `HTTP ${runStatus}` };
        }
        return { status: 0, stdout: JSON.stringify(run), stderr: "" };
      }
      if (endpoint.startsWith(`repos/${REPO}/actions/runs/${run.id}/attempts/`)) {
        const page = Number(new URLSearchParams(endpoint.split("?")[1]).get("page") ?? "1");
        const pageJobs = page === 1 ? jobs : [];
        return { status: 0, stdout: JSON.stringify({ jobs: pageJobs }), stderr: "" };
      }
      if (endpoint === `repos/${REPO}/releases/tags/${NIGHTLY_RELEASE_TAG}`) {
        if (releaseStatus !== 200) {
          return { status: 1, stdout: "", stderr: `HTTP ${releaseStatus}` };
        }
        return { status: 0, stdout: JSON.stringify(release), stderr: "" };
      }
    }
    if (args[0] === "release" && args[1] === "download") {
      const dir = args[args.indexOf("--dir") + 1];
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "nightly.json"), JSON.stringify(state));
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected gh invocation: ${args.join(" ")}`);
  };
}

function defaultEventInput(overrides = {}) {
  return {
    runId: "50169137158",
    attempt: "1",
    eventRepo: REPO,
    eventHeadRepo: REPO,
    eventWorkflowPath: ".github/workflows/nightly.yml",
    eventHeadBranch: "main",
    eventType: "schedule",
    eventHeadSha: COMMIT,
    ...overrides,
  };
}

test("gpuiNightlyAssetNames and parseGpuiNightlyAssetVersion enforce the exact three-file allowlist", () => {
  const names = gpuiNightlyAssetNames(VERSION);
  assert.deepEqual(names, {
    dmg: `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${VERSION}.dmg`,
    tarGz: `Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-${VERSION}.tar.gz`,
    checksums: `Paseo-GPUI-NATIVE-EXPERIMENTAL-SHA256SUMS-${VERSION}.txt`,
  });

  assert.equal(parseGpuiNightlyAssetVersion(names.dmg), VERSION);
  assert.equal(parseGpuiNightlyAssetVersion(names.tarGz), VERSION);
  assert.equal(parseGpuiNightlyAssetVersion(names.checksums), VERSION);

  for (const unrelated of [
    `Paseo-${VERSION}-arm64.dmg`,
    `Paseo-${VERSION}-x64.dmg`,
    `Paseo-Setup-${VERSION}-x64.exe`,
    `Paseo-${VERSION}-x86_64.AppImage`,
    `Paseo-${VERSION}-android.apk`,
    `SHA256SUMS-${VERSION}-macos.txt`,
    `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${VERSION}.zip`,
    `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${VERSION}.dmg.blockmap`,
    "Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-0.21.7.dmg",
    "nightly.json",
    "nightly-mac.yml",
    "Paseo-nightly-x86_64.AppImage",
  ]) {
    assert.equal(parseGpuiNightlyAssetVersion(unrelated), null, unrelated);
  }

  assert.throws(() => gpuiNightlyAssetNames("0.21.7"), /Nightly version/);
});

test("listPrunedGpuiAssets prunes strictly older GPUI sets and orphaned partial sets while preserving current, newer, and unrelated assets", () => {
  const assets = [
    { id: 1, name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${OLDEST_VERSION}.dmg` },
    { id: 2, name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${OLDER_VERSION}.dmg` },
    { id: 3, name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-${OLDER_VERSION}.tar.gz` },
    { id: 4, name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-SHA256SUMS-${OLDER_VERSION}.txt` },
    { id: 5, name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${VERSION}.dmg` },
    { id: 6, name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-${VERSION}.tar.gz` },
    { id: 7, name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-SHA256SUMS-${VERSION}.txt` },
    { id: 8, name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${NEWER_VERSION}.dmg` },
    { id: 9, name: `Paseo-${OLDER_VERSION}-arm64.dmg` },
    { id: 10, name: "nightly.json" },
    { id: 11, name: "nightly-mac.yml" },
  ];

  const pruned = listPrunedGpuiAssets(assets, VERSION);
  assert.deepEqual(
    pruned.map((asset) => asset.id),
    [1, 2, 3, 4],
  );
});

test("eligibility accepts a newly published Nightly even if iOS failed overall", async () => {
  const result = await checkGpuiNightlyEligibility(defaultEventInput(), {
    runGh: createEligibilityRunGh(),
  });
  assert.deepEqual(result, {
    eligible: true,
    version: VERSION,
    commit: COMMIT,
    releaseId: 999,
  });

  // Newer unpublished plan at nightlies[0] does not hide the published Nightly from this attempt.
  const withNewerUnpublished = await checkGpuiNightlyEligibility(defaultEventInput(), {
    runGh: createEligibilityRunGh({
      state: makeNightlyState({
        version: NEWER_VERSION,
        commit: OTHER_COMMIT,
        createdAt: "2026-12-17T23:00:00.000Z",
        platforms: {},
        extraEntries: makeNightlyState().nightlies,
      }),
    }),
  });
  assert.deepEqual(withNewerUnpublished, {
    eligible: true,
    version: VERSION,
    commit: COMMIT,
    releaseId: 999,
  });
});

test("eligibility rejects dry runs, skipped publish, forks, wrong workflow/branch/event, empty platforms, retries, quiet-day backfill, and moved main", async () => {
  // Skipped publish (dry_run=true or NIGHTLY_PUBLISH != true)
  {
    const runGh = createEligibilityRunGh({
      jobs: [
        {
          name: "plan",
          status: "completed",
          conclusion: "success",
          started_at: "2026-12-17T22:00:05.000Z",
          completed_at: "2026-12-17T22:00:40.000Z",
        },
        {
          name: "publish",
          status: "completed",
          conclusion: "skipped",
          started_at: "2026-12-17T22:00:41.000Z",
          completed_at: "2026-12-17T22:00:41.000Z",
        },
      ],
    });
    const res = await checkGpuiNightlyEligibility(defaultEventInput(), { runGh });
    assert.equal(res.eligible, false);
  }

  // Fork head repository
  {
    const res = await checkGpuiNightlyEligibility(
      defaultEventInput({ eventHeadRepo: "attacker/paseo" }),
      { runGh: createEligibilityRunGh() },
    );
    assert.equal(res.eligible, false);
  }

  // Wrong workflow path
  {
    const res = await checkGpuiNightlyEligibility(
      defaultEventInput({ eventWorkflowPath: ".github/workflows/ci.yml" }),
      { runGh: createEligibilityRunGh() },
    );
    assert.equal(res.eligible, false);
  }

  // Wrong branch or unsupported event
  {
    const wrongBranch = await checkGpuiNightlyEligibility(
      defaultEventInput({ eventHeadBranch: "feature" }),
      { runGh: createEligibilityRunGh() },
    );
    assert.equal(wrongBranch.eligible, false);

    const wrongEvent = await checkGpuiNightlyEligibility(
      defaultEventInput({ eventType: "pull_request" }),
      { runGh: createEligibilityRunGh() },
    );
    assert.equal(wrongEvent.eligible, false);
  }

  // Missing 0.0.0-nightly release (404)
  {
    const res = await checkGpuiNightlyEligibility(defaultEventInput(), {
      runGh: createEligibilityRunGh({ releaseStatus: 404 }),
    });
    assert.equal(res.eligible, false);
  }

  // Newest entry has empty platforms (all Nightly platforms failed)
  {
    const res = await checkGpuiNightlyEligibility(defaultEventInput(), {
      runGh: createEligibilityRunGh({
        state: makeNightlyState({ platforms: {} }),
      }),
    });
    assert.equal(res.eligible, false);
  }

  // Retry of old record or quiet-day iOS backfill (createdAt predates attempt)
  {
    const res = await checkGpuiNightlyEligibility(defaultEventInput(), {
      runGh: createEligibilityRunGh({
        state: makeNightlyState({ createdAt: "2026-12-16T22:00:25.000Z" }),
      }),
    });
    assert.equal(res.eligible, false);
  }

  // origin/main moved between Nightly trigger and plan (commit !== head_sha)
  {
    const res = await checkGpuiNightlyEligibility(defaultEventInput(), {
      runGh: createEligibilityRunGh({
        state: makeNightlyState({ commit: OTHER_COMMIT }),
      }),
    });
    assert.equal(res.eligible, false);
  }

  // Non-nightly or malformed newest entry version
  {
    const res = await checkGpuiNightlyEligibility(defaultEventInput(), {
      runGh: createEligibilityRunGh({
        state: makeNightlyState({ version: "0.21.6" }),
      }),
    });
    assert.equal(res.eligible, false);
  }

  // Ambiguous duplicate entries created within the same run attempt window
  {
    const res = await checkGpuiNightlyEligibility(defaultEventInput(), {
      runGh: createEligibilityRunGh({
        state: makeNightlyState({
          extraEntries: [
            {
              version: "0.21.7-nightly.20261217.1",
              commit: COMMIT,
              createdAt: "2026-12-17T22:00:20.000Z",
              stable: { version: "0.21.6", tag: "v0.21.6" },
              previous: null,
              notes: { sinceNightly: null, sinceStable: [] },
              platforms: { linux: { availableAt: "2026-12-17T22:30:00.000Z" } },
            },
          ],
        }),
      }),
    });
    assert.equal(res.eligible, false);
  }
});

test("stageGpuiNightlyAssets verifies original sums, drops the macOS zip, renames, and enforces the allowlist", async () => {
  const fixture = createFakeArtifacts();
  try {
    const staged = await stageGpuiNightlyAssets({
      macosDir: fixture.macosDir,
      linuxDir: fixture.linuxDir,
      stagedDir: fixture.stagedDir,
      version: VERSION,
    });
    assert.deepEqual(readdirSync(fixture.stagedDir).sort(), [
      `Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-${VERSION}.tar.gz`,
      `Paseo-GPUI-NATIVE-EXPERIMENTAL-SHA256SUMS-${VERSION}.txt`,
      `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${VERSION}.dmg`,
    ]);
    const sums = readFileSync(staged.files.checksums, "utf8");
    assert.match(
      sums,
      new RegExp(
        `${sha256Hex(Buffer.from("macos-dmg-bytes"))}  Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${VERSION}\\.dmg`,
      ),
    );
    assert.match(
      sums,
      new RegExp(
        `${sha256Hex(Buffer.from("linux-tar-bytes"))}  Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-${VERSION}\\.tar\\.gz`,
      ),
    );
    assert.doesNotMatch(sums, /\.zip/);
  } finally {
    fixture.cleanup();
  }

  // Rejects corrupt original sums and symlinks
  const corrupt = createFakeArtifacts({ corruptMacSums: true });
  try {
    await assert.rejects(
      () =>
        stageGpuiNightlyAssets({
          macosDir: corrupt.macosDir,
          linuxDir: corrupt.linuxDir,
          stagedDir: corrupt.stagedDir,
          version: VERSION,
        }),
      /checksum mismatch/i,
    );
  } finally {
    corrupt.cleanup();
  }

  const symlinked = createFakeArtifacts();
  try {
    const realTarget = path.join(symlinked.dir, "real.tar.gz");
    writeFileSync(realTarget, "linux-tar-bytes");
    rmSync(path.join(symlinked.linuxDir, "paseo-gpui-experimental-linux-x64.tar.gz"));
    symlinkSync(
      realTarget,
      path.join(symlinked.linuxDir, "paseo-gpui-experimental-linux-x64.tar.gz"),
    );
    await assert.rejects(
      () =>
        stageGpuiNightlyAssets({
          macosDir: symlinked.macosDir,
          linuxDir: symlinked.linuxDir,
          stagedDir: symlinked.stagedDir,
          version: VERSION,
        }),
      /regular file/i,
    );
    await assert.rejects(
      () =>
        stageGpuiNightlyAssets({
          macosDir: path.join(symlinked.macosDir, "Paseo-GPUI-experimental-macos-arm64.dmg"),
          linuxDir: symlinked.linuxDir,
          stagedDir: symlinked.stagedDir,
          version: VERSION,
        }),
      isRegularFileTraversalError,
    );
  } finally {
    symlinked.cleanup();
  }
});

function isRegularFileTraversalError(error) {
  if (process.platform === "win32") {
    return error?.cause?.code === "ENOENT";
  }
  return error?.code === "ENOTDIR";
}

function buildMockAssetDigest({ content, omitDigest }) {
  if (omitDigest || !content) {
    return null;
  }
  return `sha256:${sha256Hex(Buffer.from(content))}`;
}

function makePaginatedCoreAssets(count) {
  return Array.from({ length: count }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    let name = `Paseo-0.21.6-nightly.202612${day}.1-asset-${index}.bin`;
    if (index === 0) {
      name = "nightly.json";
    }
    return {
      id: index + 1,
      name,
      content: "core",
    };
  });
}

function createReleaseHarness({
  initialAssets = [],
  state = makeNightlyState(),
  failUploadName = null,
  transientPartialFailureName = null,
  concurrentConflictName = null,
  concurrentConflictContent = Buffer.from("concurrent-completed-bytes"),
  droppedResponseUploadName = null,
  failAssetListingsAfterUpload = false,
  omitDigest = false,
  corruptUploadedName = null,
} = {}) {
  const dmgContent = Buffer.from("macos-dmg-bytes");
  const tarContent = Buffer.from("linux-tar-bytes");
  const assets = initialAssets.map((asset) => ({
    state: "uploaded",
    size: asset.content?.length ?? 10,
    digest: buildMockAssetDigest({ content: asset.content, omitDigest }),
    ...asset,
  }));
  let nextId = 5000;
  let uploadedAny = false;
  const actions = [];
  const uploadAttemptsByName = new Map();

  const handleUpload = ({ name, filePath }) => {
    const attempt = (uploadAttemptsByName.get(name) ?? 0) + 1;
    uploadAttemptsByName.set(name, attempt);
    uploadedAny = true;
    if (failUploadName && name === failUploadName) {
      return { status: 1, stdout: "", stderr: `simulated upload error for ${name}` };
    }
    if (transientPartialFailureName === name && attempt === 1) {
      const partialId = ++nextId;
      assets.push({ id: partialId, name, state: "starter", size: 0, digest: null });
      actions.push(`partial:${partialId}:${name}`);
      return { status: 1, stdout: "", stderr: "HTTP 502" };
    }
    if (concurrentConflictName === name && attempt === 1) {
      const concurrentId = ++nextId;
      const bytes = Buffer.from(concurrentConflictContent);
      assets.push({
        id: concurrentId,
        name,
        size: bytes.length,
        state: "uploaded",
        digest: buildMockAssetDigest({ content: bytes, omitDigest }),
        content: bytes,
      });
      actions.push(`concurrent:${concurrentId}:${name}`);
      return { status: 1, stdout: "", stderr: "already exists (HTTP 422)" };
    }
    if (assets.some((a) => a.name === name)) {
      return { status: 1, stdout: "", stderr: "already exists (HTTP 422)" };
    }
    let bytes;
    if (corruptUploadedName === name) {
      bytes = Buffer.from("corrupted-remote");
    } else {
      bytes = readFileSync(filePath);
    }
    const id = ++nextId;
    const created = {
      id,
      name,
      size: bytes.length,
      state: "uploaded",
      digest: buildMockAssetDigest({ content: bytes, omitDigest }),
      content: bytes,
    };
    assets.push(created);
    if (droppedResponseUploadName === name && attempt === 1) {
      actions.push(`dropped-save:${id}:${name}`);
      return { status: 1, stdout: "", stderr: "connection reset by peer" };
    }
    actions.push(`upload:${id}:${name}`);
    return { status: 0, stdout: JSON.stringify(created), stderr: "" };
  };

  const handleApi = (args) => {
    assert.equal(args.includes("--clobber"), false, "automatic uploader must never pass --clobber");
    let method = "GET";
    let endpoint = "";
    let inputPath = "";
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === "-X") {
        method = args[++i];
      } else if (args[i] === "--input") {
        inputPath = args[++i];
      } else if (args[i] === "-H") {
        i += 1;
      } else if (!args[i].startsWith("-") && !endpoint) {
        endpoint = args[i];
      }
    }
    if (method === "GET" && endpoint === `repos/${REPO}/releases/tags/${NIGHTLY_RELEASE_TAG}`) {
      return {
        status: 0,
        stdout: JSON.stringify({
          id: 999,
          tag_name: NIGHTLY_RELEASE_TAG,
          upload_url: `https://uploads.github.com/repos/${REPO}/releases/999/assets{?name,label}`,
          draft: false,
          prerelease: true,
        }),
        stderr: "",
      };
    }
    if (method === "GET" && endpoint.startsWith(`repos/${REPO}/releases/999/assets`)) {
      if (failAssetListingsAfterUpload && uploadedAny) {
        return { status: 1, stdout: "", stderr: "HTTP 502 Bad Gateway" };
      }
      const page = Number(new URLSearchParams(endpoint.split("?")[1]).get("page") ?? "1");
      const start = (page - 1) * 100;
      return { status: 0, stdout: JSON.stringify(assets.slice(start, start + 100)), stderr: "" };
    }
    if (
      method === "POST" &&
      endpoint.startsWith(`https://uploads.github.com/repos/${REPO}/releases/999/assets?`)
    ) {
      const name = new URL(endpoint).searchParams.get("name") ?? "";
      return handleUpload({ name, filePath: inputPath });
    }
    if (method === "DELETE" && endpoint.startsWith(`repos/${REPO}/releases/assets/`)) {
      const id = Number(endpoint.split("/").pop());
      const idx = assets.findIndex((a) => a.id === id);
      if (idx === -1) {
        return { status: 1, stdout: "", stderr: "HTTP 404" };
      }
      const [removed] = assets.splice(idx, 1);
      actions.push(`delete:${removed.id}:${removed.name}`);
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected gh api invocation: ${args.join(" ")}`);
  };

  const runGh = (args) => {
    if (args[0] === "api") {
      return handleApi(args);
    }
    if (args[0] === "release" && args[1] === "download") {
      const dir = args[args.indexOf("--dir") + 1];
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "nightly.json"), JSON.stringify(state));
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected gh invocation: ${args.join(" ")}`);
  };

  const hashRemoteAsset = async (asset, ctx) => {
    assert.equal(ctx.repo, REPO);
    const stored = assets.find((candidate) => candidate.id === asset.id);
    assert.ok(stored, `Expected stored asset ${asset.id}`);
    const content = Buffer.from(stored.content ?? "");
    return { hash: sha256Hex(content), size: content.length };
  };
  return {
    assets,
    actions,
    uploadAttemptsByName,
    runGh,
    hashRemoteAsset,
    dmgContent,
    tarContent,
  };
}

test("publishGpuiNightly paginates >100 assets, uploads sums last without --clobber, verifies hashes, and prunes only older GPUI assets", async () => {
  const coreAssets = makePaginatedCoreAssets(175);
  const olderGpui = [
    {
      id: 401,
      name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${OLDER_VERSION}.dmg`,
      content: "old-dmg",
    },
    {
      id: 402,
      name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-${OLDER_VERSION}.tar.gz`,
      content: "old-tar",
    },
    {
      id: 403,
      name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-SHA256SUMS-${OLDER_VERSION}.txt`,
      content: "old-sums",
    },
    {
      id: 404,
      name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${OLDEST_VERSION}.dmg`,
      content: "orphan-dmg",
    },
  ];
  const harness = createReleaseHarness({
    initialAssets: [...coreAssets, ...olderGpui],
    omitDigest: true,
  });
  const fixture = createFakeArtifacts({
    dmgContent: harness.dmgContent,
    tarContent: harness.tarContent,
  });
  try {
    const result = await publishGpuiNightly(
      {
        repo: REPO,
        tag: NIGHTLY_RELEASE_TAG,
        version: VERSION,
        commit: COMMIT,
        macosDir: fixture.macosDir,
        linuxDir: fixture.linuxDir,
        stagedDir: fixture.stagedDir,
      },
      {
        runGh: harness.runGh,
        hashRemoteAsset: harness.hashRemoteAsset,
        sleep: async () => {},
        log: () => {},
        warn: () => {},
        uploadAttempts: 1,
        uploadBackoffMs: 0,
      },
    );

    assert.equal(result.status, "uploaded");
    assert.deepEqual(
      harness.actions.filter((a) => a.startsWith("upload:")).map((a) => a.split(":")[2]),
      [
        `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${VERSION}.dmg`,
        `Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-${VERSION}.tar.gz`,
        `Paseo-GPUI-NATIVE-EXPERIMENTAL-SHA256SUMS-${VERSION}.txt`,
      ],
    );
    assert.deepEqual(
      harness.actions.filter((a) => a.startsWith("delete:")).map((a) => Number(a.split(":")[1])),
      [401, 402, 403, 404],
    );
    assert.equal(
      coreAssets.every((core) => harness.assets.some((a) => a.id === core.id)),
      true,
    );
  } finally {
    fixture.cleanup();
  }
});

test("publishGpuiNightly skips identical complete set, fails closed on conflict, rolls back only newly created IDs, and skips stale builds", async () => {
  const fixture = createFakeArtifacts();
  try {
    const names = gpuiNightlyAssetNames(VERSION);
    const dmgBytes = Buffer.from("macos-dmg-bytes");
    const tarBytes = Buffer.from("linux-tar-bytes");
    const sumsBytes = Buffer.from(
      `${sha256Hex(tarBytes)}  ${names.tarGz}\n${sha256Hex(dmgBytes)}  ${names.dmg}\n`,
    );

    // 1. Identical complete set already present -> skip upload, prune older GPUI asset
    {
      const harness = createReleaseHarness({
        initialAssets: [
          { id: 10, name: names.dmg, content: dmgBytes },
          { id: 11, name: names.tarGz, content: tarBytes },
          { id: 12, name: names.checksums, content: sumsBytes },
          {
            id: 13,
            name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${OLDER_VERSION}.dmg`,
            content: "old",
          },
        ],
      });
      const res = await publishGpuiNightly(
        {
          repo: REPO,
          version: VERSION,
          commit: COMMIT,
          macosDir: fixture.macosDir,
          linuxDir: fixture.linuxDir,
          stagedDir: fixture.stagedDir,
        },
        {
          runGh: harness.runGh,
          hashRemoteAsset: harness.hashRemoteAsset,
          sleep: async () => {},
          log: () => {},
          warn: () => {},
          uploadAttempts: 1,
          uploadBackoffMs: 0,
        },
      );
      assert.equal(res.status, "already_present");
      assert.deepEqual(harness.actions, [
        `delete:13:Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${OLDER_VERSION}.dmg`,
      ]);
    }

    // 2. Same-version conflict -> fail closed without uploading or deleting
    {
      const harness = createReleaseHarness({
        initialAssets: [{ id: 10, name: names.dmg, content: Buffer.from("different-dmg") }],
      });
      await assert.rejects(
        () =>
          publishGpuiNightly(
            {
              repo: REPO,
              version: VERSION,
              commit: COMMIT,
              macosDir: fixture.macosDir,
              linuxDir: fixture.linuxDir,
              stagedDir: fixture.stagedDir,
            },
            {
              runGh: harness.runGh,
              hashRemoteAsset: harness.hashRemoteAsset,
              sleep: async () => {},
              log: () => {},
              warn: () => {},
              uploadAttempts: 1,
              uploadBackoffMs: 0,
            },
          ),
        /conflict/i,
      );
      assert.deepEqual(harness.actions, []);
    }

    // 3. Partial pre-existing DMG + interrupted tar upload -> rolls back nothing pre-existing;
    //    if tar succeeds and sums fails -> rolls back ONLY newly created tar ID, keeps pre-existing DMG and older set
    {
      const harness = createReleaseHarness({
        initialAssets: [
          { id: 10, name: names.dmg, content: dmgBytes },
          {
            id: 13,
            name: `Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-${OLDER_VERSION}.dmg`,
            content: "old",
          },
        ],
        failUploadName: names.checksums,
      });
      await assert.rejects(
        () =>
          publishGpuiNightly(
            {
              repo: REPO,
              version: VERSION,
              commit: COMMIT,
              macosDir: fixture.macosDir,
              linuxDir: fixture.linuxDir,
              stagedDir: fixture.stagedDir,
            },
            {
              runGh: harness.runGh,
              hashRemoteAsset: harness.hashRemoteAsset,
              sleep: async () => {},
              log: () => {},
              warn: () => {},
              uploadAttempts: 1,
              uploadBackoffMs: 0,
            },
          ),
        /Failed to upload/,
      );
      assert.deepEqual(harness.actions, [
        `upload:5001:${names.tarGz}`,
        `delete:5001:${names.tarGz}`,
      ]);
      assert.equal(
        harness.assets.some((a) => a.id === 10),
        true,
      );
      assert.equal(
        harness.assets.some((a) => a.id === 13),
        true,
      );
    }

    // 4. Stale completion (nightly.json moved to newer Nightly) -> skips cleanly
    {
      const harness = createReleaseHarness({
        state: makeNightlyState({ version: NEWER_VERSION, commit: OTHER_COMMIT }),
      });
      const res = await publishGpuiNightly(
        {
          repo: REPO,
          version: VERSION,
          commit: COMMIT,
          macosDir: fixture.macosDir,
          linuxDir: fixture.linuxDir,
          stagedDir: fixture.stagedDir,
        },
        {
          runGh: harness.runGh,
          hashRemoteAsset: harness.hashRemoteAsset,
          sleep: async () => {},
          log: () => {},
          warn: () => {},
          uploadAttempts: 1,
          uploadBackoffMs: 0,
        },
      );
      assert.equal(res.status, "skipped_stale");
      assert.deepEqual(harness.actions, []);
    }

    // 5. Unpublished newer plan at nightlies[0] does not block uploading the live published Nightly
    {
      const harness = createReleaseHarness({
        state: makeNightlyState({
          version: NEWER_VERSION,
          commit: OTHER_COMMIT,
          platforms: {},
          extraEntries: makeNightlyState().nightlies,
        }),
      });
      const res = await publishGpuiNightly(
        {
          repo: REPO,
          version: VERSION,
          commit: COMMIT,
          macosDir: fixture.macosDir,
          linuxDir: fixture.linuxDir,
          stagedDir: fixture.stagedDir,
        },
        {
          runGh: harness.runGh,
          hashRemoteAsset: harness.hashRemoteAsset,
          sleep: async () => {},
          log: () => {},
          warn: () => {},
          uploadAttempts: 1,
          uploadBackoffMs: 0,
        },
      );
      assert.equal(res.status, "uploaded");
    }

    // 6. Refuses non-0.0.0-nightly tag
    await assert.rejects(
      () =>
        publishGpuiNightly({
          repo: REPO,
          tag: "v0.21.7",
          version: VERSION,
          commit: COMMIT,
          macosDir: fixture.macosDir,
          linuxDir: fixture.linuxDir,
          stagedDir: fixture.stagedDir,
        }),
      /Refusing/,
    );
  } finally {
    fixture.cleanup();
  }
});

test("defaultHashRemoteAsset streams payloads larger than spawnSync maxBuffer without ENOBUFS", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-gpui-stream-"));
  const fakeGhScript = path.join(dir, "fake-gh.mjs");
  const payload = Buffer.alloc(2 * 1024 * 1024 + 137, 0x61);
  try {
    writeFileSync(fakeGhScript, `process.stdout.write(Buffer.alloc(${payload.length}, 0x61));\n`);
    const result = await defaultHashRemoteAsset({
      repo: REPO,
      asset: { id: 777, name: "large.dmg" },
      command: process.execPath,
      prefixArgs: [fakeGhScript],
    });
    assert.deepEqual(result, {
      hash: sha256Hex(payload),
      size: payload.length,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publishGpuiNightly verifies and uploads a pre-staged directory without re-staging", async () => {
  const fixture = createFakeArtifacts();
  try {
    await stageGpuiNightlyAssets({
      macosDir: fixture.macosDir,
      linuxDir: fixture.linuxDir,
      stagedDir: fixture.stagedDir,
      version: VERSION,
    });

    const harness = createReleaseHarness();
    const res = await publishGpuiNightly(
      {
        repo: REPO,
        version: VERSION,
        commit: COMMIT,
        stagedDir: fixture.stagedDir,
      },
      {
        runGh: harness.runGh,
        hashRemoteAsset: harness.hashRemoteAsset,
        sleep: async () => {},
        log: () => {},
        warn: () => {},
        uploadAttempts: 1,
        uploadBackoffMs: 0,
      },
    );
    assert.equal(res.status, "uploaded");

    // Rejects unexpected extra files in stagedDir before touching the release.
    writeFileSync(path.join(fixture.stagedDir, "extra.zip"), "bad");
    await assert.rejects(
      () =>
        publishGpuiNightly(
          {
            repo: REPO,
            version: VERSION,
            commit: COMMIT,
            stagedDir: fixture.stagedDir,
          },
          { runGh: harness.runGh },
        ),
      /unexpected files/i,
    );
  } finally {
    fixture.cleanup();
  }
});

test("publishGpuiNightly retries transient upload failures via uploadWithRetry and cleans up partial assets between attempts", async () => {
  const fixture = createFakeArtifacts();
  const names = gpuiNightlyAssetNames(VERSION);
  const harness = createReleaseHarness({
    transientPartialFailureName: names.dmg,
  });

  try {
    const res = await publishGpuiNightly(
      {
        repo: REPO,
        version: VERSION,
        commit: COMMIT,
        macosDir: fixture.macosDir,
        linuxDir: fixture.linuxDir,
        stagedDir: fixture.stagedDir,
      },
      {
        runGh: harness.runGh,
        hashRemoteAsset: harness.hashRemoteAsset,
        sleep: async () => {},
        log: () => {},
        warn: () => {},
        uploadAttempts: 2,
        uploadBackoffMs: 0,
      },
    );
    assert.equal(res.status, "uploaded");
    assert.equal(harness.uploadAttemptsByName.get(names.dmg), 2);
    assert.deepEqual(harness.actions, [
      `partial:5001:${names.dmg}`,
      `delete:5001:${names.dmg}`,
      `upload:5002:${names.dmg}`,
      `upload:5003:${names.tarGz}`,
      `upload:5004:${names.checksums}`,
    ]);
  } finally {
    fixture.cleanup();
  }
});

test("publishGpuiNightly leaves unexpected completed concurrent assets intact on name conflict", async () => {
  const fixture = createFakeArtifacts();
  const names = gpuiNightlyAssetNames(VERSION);

  try {
    // 1. Different-byte conflict fails closed without deleting the concurrent completed asset.
    {
      const harness = createReleaseHarness({
        concurrentConflictName: names.dmg,
      });
      await assert.rejects(
        () =>
          publishGpuiNightly(
            {
              repo: REPO,
              version: VERSION,
              commit: COMMIT,
              macosDir: fixture.macosDir,
              linuxDir: fixture.linuxDir,
              stagedDir: fixture.stagedDir,
            },
            {
              runGh: harness.runGh,
              hashRemoteAsset: harness.hashRemoteAsset,
              sleep: async () => {},
              log: () => {},
              warn: () => {},
              uploadAttempts: 2,
              uploadBackoffMs: 0,
            },
          ),
        /conflict/i,
      );
      assert.deepEqual(harness.actions, [`concurrent:5001:${names.dmg}`]);
      assert.equal(harness.uploadAttemptsByName.get(names.tarGz), undefined);
      assert.equal(
        harness.assets.some((asset) => asset.id === 5001 && asset.name === names.dmg),
        true,
      );
    }

    // 2. Identical-byte conflict keeps the concurrent completed asset out of rollback even if a sibling upload fails.
    {
      const harness = createReleaseHarness({
        concurrentConflictName: names.dmg,
        concurrentConflictContent: Buffer.from("macos-dmg-bytes"),
        failUploadName: names.tarGz,
      });
      await assert.rejects(
        () =>
          publishGpuiNightly(
            {
              repo: REPO,
              version: VERSION,
              commit: COMMIT,
              macosDir: fixture.macosDir,
              linuxDir: fixture.linuxDir,
              stagedDir: fixture.stagedDir,
            },
            {
              runGh: harness.runGh,
              hashRemoteAsset: harness.hashRemoteAsset,
              sleep: async () => {},
              log: () => {},
              warn: () => {},
              uploadAttempts: 1,
              uploadBackoffMs: 0,
            },
          ),
        /Failed to upload/,
      );
      assert.deepEqual(harness.actions, [`concurrent:5001:${names.dmg}`]);
      assert.equal(harness.uploadAttemptsByName.get(names.tarGz), 1);
      assert.equal(
        harness.assets.some((asset) => asset.id === 5001 && asset.name === names.dmg),
        true,
      );
    }
  } finally {
    fixture.cleanup();
  }
});

test("publishGpuiNightly rolls back uploaded IDs even when subsequent asset listings fail", async () => {
  const fixture = createFakeArtifacts();
  const names = gpuiNightlyAssetNames(VERSION);
  const harness = createReleaseHarness({
    failAssetListingsAfterUpload: true,
    failUploadName: names.tarGz,
  });

  try {
    await assert.rejects(
      () =>
        publishGpuiNightly(
          {
            repo: REPO,
            version: VERSION,
            commit: COMMIT,
            macosDir: fixture.macosDir,
            linuxDir: fixture.linuxDir,
            stagedDir: fixture.stagedDir,
          },
          {
            runGh: harness.runGh,
            hashRemoteAsset: harness.hashRemoteAsset,
            sleep: async () => {},
            log: () => {},
            warn: () => {},
            uploadAttempts: 1,
            uploadBackoffMs: 0,
          },
        ),
      /Failed to upload/,
    );
    assert.deepEqual(harness.actions, [`upload:5001:${names.dmg}`, `delete:5001:${names.dmg}`]);
    assert.equal(harness.assets.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("publishGpuiNightly reconciles matching asset saved before dropped connection instead of retrying into conflict", async () => {
  const fixture = createFakeArtifacts();
  const names = gpuiNightlyAssetNames(VERSION);
  try {
    // 1. Reconciles matching asset saved before dropped connection and completes publish cleanly.
    {
      const harness = createReleaseHarness({
        droppedResponseUploadName: names.dmg,
      });
      const res = await publishGpuiNightly(
        {
          repo: REPO,
          version: VERSION,
          commit: COMMIT,
          macosDir: fixture.macosDir,
          linuxDir: fixture.linuxDir,
          stagedDir: fixture.stagedDir,
        },
        {
          runGh: harness.runGh,
          hashRemoteAsset: harness.hashRemoteAsset,
          sleep: async () => {},
          log: () => {},
          warn: () => {},
          uploadAttempts: 2,
          uploadBackoffMs: 0,
        },
      );
      assert.equal(res.status, "uploaded");
      assert.equal(harness.uploadAttemptsByName.get(names.dmg), 1);
      assert.deepEqual(harness.actions, [
        `dropped-save:5001:${names.dmg}`,
        `upload:5002:${names.tarGz}`,
        `upload:5003:${names.checksums}`,
      ]);
    }

    // 2. Rolls back dropped-response DMG if a subsequent sibling upload fails permanently.
    {
      const harness = createReleaseHarness({
        droppedResponseUploadName: names.dmg,
        failUploadName: names.tarGz,
      });
      await assert.rejects(
        () =>
          publishGpuiNightly(
            {
              repo: REPO,
              version: VERSION,
              commit: COMMIT,
              macosDir: fixture.macosDir,
              linuxDir: fixture.linuxDir,
              stagedDir: fixture.stagedDir,
            },
            {
              runGh: harness.runGh,
              hashRemoteAsset: harness.hashRemoteAsset,
              sleep: async () => {},
              log: () => {},
              warn: () => {},
              uploadAttempts: 1,
              uploadBackoffMs: 0,
            },
          ),
        /Failed to upload/,
      );
      assert.equal(harness.uploadAttemptsByName.get(names.tarGz), 1);
      assert.deepEqual(harness.actions, [
        `dropped-save:5001:${names.dmg}`,
        `delete:5001:${names.dmg}`,
      ]);
      assert.equal(harness.assets.length, 0);
    }
  } finally {
    fixture.cleanup();
  }
});
