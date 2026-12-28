#!/usr/bin/env npx tsx

/**
 * `paseo plugin install --require`: one command installs a plugin and marks it required.
 *
 * Runs the CLI against a real isolated daemon. A fresh daemon has plugins disabled, which is the
 * case where the install succeeds and the requirement cannot be recorded.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { connectToDaemon } from "../src/utils/client.js";
import { resolveCliVersion } from "../src/version.js";
import { createE2ETestContext } from "./helpers/test-daemon.ts";

console.log("=== Plugin Install --require ===\n");

const execFileAsync = promisify(execFile);

async function writePlugin(directory: string, id: string): Promise<void> {
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id, requirements: { paseo: `>=${resolveCliVersion()}` } }),
  );
  await writeFile(
    path.join(directory, "index.server.ts"),
    "export default function contribute() {\n  return () => undefined;\n}\n",
  );
}

async function commitAll(directory: string): Promise<void> {
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "Paseo Tests"],
    ["config", "user.email", "paseo@example.test"],
    ["add", "-A"],
    ["commit", "-m", "initial"],
  ]) {
    await execFileAsync("git", args, { cwd: directory });
  }
}

const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-require-directory-"));
const repository = await mkdtemp(path.join(tmpdir(), "paseo-plugin-require-git-"));
const context = await createE2ETestContext({ timeout: 45_000 });

async function listPlugins(): Promise<Array<{ id: string; required?: boolean }>> {
  const result = await context.paseo(["plugin", "ls", "--json"]);
  assert.equal(result.exitCode, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function remove(id: string): Promise<void> {
  const result = await context.paseo(["plugin", "remove", id, "--json"]);
  assert.equal(result.exitCode, 0, result.stderr);
}

try {
  await writePlugin(directory, "guard");
  await writePlugin(repository, "git-guard");
  await commitAll(repository);

  console.log("Test 1: reports an installed plugin that could not be marked required");
  {
    const result = await context.paseo(["plugin", "install", directory, "--require", "--json"]);
    assert.equal(result.exitCode, 1, result.stdout);
    // The trust acknowledgement precedes the structured error on stderr.
    const errorStart = result.stderr.indexOf("{");
    assert.notEqual(errorStart, -1, result.stderr);
    const { error } = JSON.parse(result.stderr.slice(errorStart));
    assert.equal(error.code, "PLUGIN_REQUIRE_FAILED");
    assert.equal(
      error.message,
      'Installed plugin "guard", but could not mark it required: Request failed: Cannot mark a plugin as required while plugins are disabled',
    );
    assert.equal(
      error.details,
      "Fix the cause, then run against the same host: paseo plugin require guard",
    );
    const plugins = await listPlugins();
    assert.deepEqual(
      plugins.map((plugin) => [plugin.id, plugin.required === true]),
      [["guard", false]],
    );
    await remove("guard");
  }
  console.log("✓ partial result is reported and left installed\n");

  const client = await connectToDaemon({
    target: { kind: "endpoint", host: `127.0.0.1:${context.port}` },
  });
  await client.patchDaemonConfig({ pluginsEnabled: true });
  await client.close();

  console.log("Test 2: install without --require leaves the plugin optional");
  {
    const result = await context.paseo(["plugin", "install", directory, "--json"]);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.notEqual(JSON.parse(result.stdout).required, true);
    await remove("guard");
  }
  console.log("✓ default install is unchanged\n");

  console.log("Test 3: --require marks every source form required in one command");
  for (const [source, extraArgs, id] of [
    [directory, ["--id", "renamed-guard"], "renamed-guard"],
    [`git:${pathToFileURL(repository).href}`, [], "git-guard"],
  ] as const) {
    const result = await context.paseo([
      "plugin",
      "add",
      source,
      ...extraArgs,
      "--require",
      "--json",
    ]);
    assert.equal(result.exitCode, 0, result.stderr);
    const installed = JSON.parse(result.stdout);
    assert.equal(installed.id, id);
    assert.equal(installed.required, true);
    assert.equal(installed.status, "running");
    assert.equal((await listPlugins()).find((plugin) => plugin.id === id)?.required, true);
    await remove(id);
  }
  console.log("✓ directory and Git installs are required\n");
} finally {
  await context.stop();
  await rm(directory, { recursive: true, force: true });
  await rm(repository, { recursive: true, force: true });
}
