// Runs the shell of the Nightly workflow's publish job against a fake `gh`, so
// partial failures and retries are checked without touching a real release.
// Workflows are parsed with Ruby's Psych, like release-triggers.test.mjs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const VERSION = "0.21.4-nightly.20261215.1";
const PREVIOUS = "0.21.4-nightly.20261214.1";

function publishSteps() {
  const workflow = JSON.parse(
    execFileSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        "puts JSON.generate(YAML.safe_load_file(ARGV[0], aliases: true))",
        ".github/workflows/nightly.yml",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    ),
  );
  const steps = workflow.jobs.publish.steps;
  const run = (name) => steps.find((step) => step.name === name).run;
  return {
    download: run("Download the record and the desktop builds"),
    publish: run("Publish each platform"),
  };
}

const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$SIM/gh.log"
case "$1 $2" in
  "api repos/"*) echo '{"id":1,"tag_name":"0.0.0-nightly","name":"Paseo Nightly"}' ;;
  "release download") mkdir -p "$7" && cp "$SIM/fixture/nightly.json" "$7/" ;;
  "run download")
    source="$SIM/fixture/artifacts/$5"
    [[ -d "$source" ]] || exit 1
    mkdir -p "$7" && cp "$source"/* "$7/" ;;
  "release upload")
    if [[ -n "\${FAIL_UPLOAD:-}" && "$4" == *"$FAIL_UPLOAD"* ]]; then exit 1; fi
    echo "$4" >> "$SIM/uploads.log"
    if [[ "$4" == nightly/nightly.json ]]; then cp "$4" "$SIM/published-nightly.json"; fi ;;
  *) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`;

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

const ARTIFACTS = {
  "desktop-macos-arm64": [`Paseo-${VERSION}-arm64.dmg`, `Paseo-${VERSION}-arm64.zip`],
  "desktop-macos-x64": [`Paseo-${VERSION}-x64.dmg`, `Paseo-${VERSION}-x64.zip`],
  "desktop-windows": [
    `Paseo-Setup-${VERSION}.exe`,
    `Paseo-Setup-${VERSION}.exe.blockmap`,
    `Paseo-Setup-${VERSION}-x64.exe`,
    `Paseo-Setup-${VERSION}-arm64.exe`,
    "nightly.yml",
  ],
  "desktop-linux": [
    `Paseo-${VERSION}-x86_64.AppImage`,
    `Paseo-${VERSION}-amd64.deb`,
    "nightly-linux.yml",
  ],
};

function macManifest(arch) {
  return [
    `version: ${VERSION}`,
    "files:",
    `  - url: Paseo-${VERSION}-${arch}.zip`,
    "    sha512: abc",
    "    size: 1",
    `path: Paseo-${VERSION}-${arch}.zip`,
    "sha512: abc",
    "releaseDate: '2026-12-15T05:00:00.000Z'",
    "",
  ].join("\n");
}

/** Runs the download and publish steps for a record and returns what reached the release. */
function publish({ record, platforms, npmResult = "success", failUpload }) {
  const sim = mkdtempSync(path.join(tmpdir(), "paseo-nightly-publish-"));
  try {
    cpSync(path.join(repoRoot, "scripts"), path.join(sim, "scripts"), {
      recursive: true,
      filter: (source) => !source.includes("node_modules"),
    });
    // merge-mac-manifest.mjs needs js-yaml, which this contract job does not install.
    // It has its own tests, so the sandbox keeps the arm64 manifest instead.
    writeFileSync(
      path.join(sim, "scripts", "merge-mac-manifest.mjs"),
      'import { copyFileSync } from "node:fs";\ncopyFileSync(process.argv[2], process.argv[4]);\n',
    );
    mkdirSync(path.join(sim, "bin"));
    writeFileSync(path.join(sim, "bin", "gh"), FAKE_GH);
    chmodSync(path.join(sim, "bin", "gh"), 0o755);
    mkdirSync(path.join(sim, "fixture"));
    writeFileSync(
      path.join(sim, "fixture", "nightly.json"),
      JSON.stringify({ schemaVersion: 1, nightlies: record }),
    );
    for (const [artifact, files] of Object.entries(ARTIFACTS)) {
      const directory = path.join(sim, "fixture", "artifacts", artifact);
      mkdirSync(directory, { recursive: true });
      for (const file of files) {
        writeFileSync(path.join(directory, file), `${artifact}/${file}`);
      }
      if (artifact.startsWith("desktop-macos-")) {
        writeFileSync(
          path.join(directory, "nightly-mac.yml"),
          macManifest(artifact.replace("desktop-macos-", "")),
        );
      }
    }

    const env = {
      ...process.env,
      PATH: `${path.join(sim, "bin")}:${process.env.PATH}`,
      SIM: sim,
      VERSION,
      NIGHTLY_TAG: "0.0.0-nightly",
      GH_REPO: "getpaseo/paseo",
      DESKTOP_RUN: "42",
      PLATFORMS: platforms,
      NPM_RESULT: npmResult,
      FAIL_UPLOAD: failUpload ?? "",
    };
    const steps = publishSteps();
    for (const script of [steps.download, steps.publish]) {
      const result = spawnSync("bash", ["-c", script], { cwd: sim, env, encoding: "utf8" });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    }

    const uploads = readFileSync(path.join(sim, "uploads.log"), "utf8").trim().split("\n");
    const published = JSON.parse(readFileSync(path.join(sim, "published-nightly.json"), "utf8"));
    const headOf = (platform) =>
      published.nightlies.find((nightly) => nightly.platforms[platform])?.version ?? null;
    return { uploads: uploads.map((upload) => path.basename(upload)), headOf };
  } finally {
    rmSync(sim, { recursive: true, force: true });
  }
}

test("a platform that fails to publish keeps its previous Nightly while the others publish", () => {
  const result = publish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "macos windows linux npm",
    failUpload: "manifests/nightly.yml",
  });

  assert.equal(result.headOf("macos"), VERSION);
  assert.equal(result.headOf("windows"), PREVIOUS, "Windows keeps the Nightly its feed offers");
  assert.equal(result.headOf("linux"), VERSION);
  assert.equal(result.headOf("npm"), VERSION);
  assert.ok(result.uploads.includes("nightly-mac.yml"));
  assert.ok(result.uploads.includes("nightly-linux.yml"));
  // The record is saved after each platform, before the next one can fail.
  assert.ok(result.uploads.indexOf("nightly.json") < result.uploads.indexOf("nightly-linux.yml"));
});

test("the newest Linux Nightly is also published under one unversioned name with its checksum", () => {
  const result = publish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "macos windows linux npm",
  });

  assert.ok(result.uploads.includes("Paseo-nightly-x86_64.AppImage"));
  assert.ok(result.uploads.includes("SHA256SUMS-nightly-linux.txt"));
  assert.ok(result.uploads.includes(`Paseo-${VERSION}-x86_64.AppImage`));
});

test("Windows publishes the combined installer its manifest points to", () => {
  const result = publish({
    record: [entry(VERSION, 15, []), entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"])],
    platforms: "windows",
    npmResult: "skipped",
  });

  assert.ok(result.uploads.includes(`Paseo-Setup-${VERSION}.exe`));
  assert.ok(result.uploads.includes(`Paseo-Setup-${VERSION}.exe.blockmap`));
  assert.ok(result.uploads.includes(`Paseo-Setup-${VERSION}-x64.exe`));
  assert.ok(result.uploads.includes("nightly.yml"));
});

test("a retry publishes only the platforms its Nightly is missing and leaves live files alone", () => {
  const result = publish({
    record: [
      entry(VERSION, 15, ["macos", "linux", "npm"]),
      entry(PREVIOUS, 14, ["macos", "windows", "linux", "npm"]),
    ],
    platforms: "windows",
    npmResult: "skipped",
  });

  assert.equal(result.headOf("windows"), VERSION);
  const touched = result.uploads.filter(
    (upload) =>
      upload.includes("x86_64") ||
      upload.endsWith(".dmg") ||
      upload.endsWith(".zip") ||
      upload === "nightly-mac.yml" ||
      upload === "nightly-linux.yml",
  );
  assert.deepEqual(touched, []);
});
