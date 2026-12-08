import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runGradle } from "./gradlew.mjs";
import { runCommand } from "./run-command.mjs";

const captured = { stdio: "pipe", encoding: "utf8" };

test("starts npm, which is a .cmd file on Windows", () => {
  const result = runCommand("npm", ["--version"], captured);

  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test("runs the project's Gradle wrapper and passes each argument unchanged", () => {
  const project = mkdtempSync(path.join(tmpdir(), "gradle wrapper "));
  try {
    writeFileSync(
      path.join(project, "print.mjs"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );
    writeFileSync(path.join(project, "gradlew.bat"), '@node "%~dp0print.mjs" %*\r\n');
    writeFileSync(
      path.join(project, "gradlew"),
      '#!/bin/sh\nexec node "$(dirname "$0")/print.mjs" "$@"\n',
    );
    chmodSync(path.join(project, "gradlew"), 0o755);
    const args = [
      "-PreactNativeArchitectures=armeabi-v7a,arm64-v8a",
      "--tests",
      "*ListRenderingTest",
    ];

    const result = runGradle(args, { cwd: project, ...captured });

    assert.deepEqual(JSON.parse(result.stdout), args);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("hands a user's arguments to Node unchanged and exits with its status", () => {
  const moduleUrl = new URL("./run-command.mjs", import.meta.url).href;
  const launcher = `
    import { runForeground } from ${JSON.stringify(moduleUrl)};
    runForeground(process.execPath, [
      "-e",
      "console.log(process.argv[1]); process.exit(3)",
      'say "hi" at 100% & more',
    ]);
  `;

  const result = spawnSync(process.execPath, ["--input-type=module", "-e", launcher], captured);

  assert.equal(result.stdout.trim(), 'say "hi" at 100% & more');
  assert.equal(result.status, 3);
});
