import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bridgeModule = "packages/server/dist/server/server/agent/providers/opencode/bridge.js";
const cliEntry = "packages/cli/dist/index.js";
const terminalModule = "packages/server/dist/server/terminal/terminal.js";
const sherpaModule =
  "packages/server/dist/server/server/speech/providers/local/sherpa/sherpa-onnx-node-loader.js";
const sherpaEnvModule =
  "packages/server/dist/server/server/speech/providers/local/sherpa/sherpa-runtime-env.js";

// Mirrors nix/package.nix's installPhase: copy every traced path into $out.
async function installTracedDaemon(outRoot) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [path.join(repoRoot, "scripts/trace-daemon.mjs")],
    { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 },
  );
  for (const file of stdout.split("\n").filter(Boolean)) {
    await cp(path.join(repoRoot, file), path.join(outRoot, file), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
}

test("traced daemon closure ships runtime dependencies and OpenCode bridge plugins", async () => {
  const outRoot = await mkdtemp(path.join(os.tmpdir(), "trace-daemon-dist-"));
  try {
    await installTracedDaemon(outRoot);

    const runtimeEdges = [
      [cliEntry, "@getpaseo/server"],
      [cliEntry, "@getpaseo/cli/bin/paseo"],
      [terminalModule, "node-pty/package.json"],
      [sherpaModule, "sherpa-onnx-node"],
      [sherpaEnvModule, "sherpa-onnx-node/package.json"],
    ];
    for (const [importer, specifier] of runtimeEdges) {
      const resolved = createRequire(path.join(outRoot, importer)).resolve(specifier);
      assert.ok(
        resolved.startsWith(outRoot + path.sep),
        `expected ${importer} -> ${specifier} to resolve inside installed closure, got ${resolved}`,
      );
    }

    // Verify the runtime Sherpa loader env resolves the native platform package inside outRoot
    // via sherpa-onnx-node (without requiring hoisting to the server package).
    const { resolveSherpaLoaderEnv, sherpaPlatformPackageName } = await import(
      pathToFileURL(path.join(outRoot, sherpaEnvModule)).href
    );
    const resolvedSherpa = resolveSherpaLoaderEnv();
    assert.ok(resolvedSherpa, "expected resolveSherpaLoaderEnv() to resolve inside outRoot");
    assert.equal(resolvedSherpa.packageName, sherpaPlatformPackageName());
    assert.ok(
      resolvedSherpa.libDir.startsWith(outRoot + path.sep),
      `expected sherpa libDir inside installed closure, got ${resolvedSherpa.libDir}`,
    );
    assert.ok(existsSync(path.join(resolvedSherpa.libDir, "package.json")));

    const installedBridgeUrl = pathToFileURL(path.join(outRoot, bridgeModule)).href;
    const { loadOpenCodeBridgePluginArtifact } = await import(installedBridgeUrl);

    for (const version of [1, 2]) {
      const artifact = await loadOpenCodeBridgePluginArtifact(
        installedBridgeUrl,
        undefined,
        version,
      );
      assert.ok(artifact.byteLength > 0, `OpenCode v${version} bridge plugin is empty`);
    }

    for (const requiredAsset of [
      "packages/server/dist/server/skills/paseo/SKILL.md",
      "packages/server/dist/server/terminal-worker/terminal-worker.mjs",
      "packages/server/dist/server/terminal-worker/wasm/ghostty-vt.wasm",
      "packages/server/dist/server/terminal-worker/wasm/ghostty-callbacks.wasm",
      "packages/server/dist/server/terminal-worker/shell-integration/zsh/.zshenv",
      "packages/server/dist/server/terminal/ghostty-vt/wasm/ghostty-vt.wasm",
      "packages/server/dist/server/terminal/ghostty-vt/wasm/ghostty-callbacks.wasm",
      "packages/server/dist/server/server/agent/providers/opencode/v2/state.mjs",
      "packages/server/dist/server/server/speech/providers/local/sherpa/assets/silero_vad.onnx",
    ]) {
      assert.ok(
        existsSync(path.join(outRoot, requiredAsset)),
        `expected traced daemon closure to include ${requiredAsset}`,
      );
    }
  } finally {
    await rm(outRoot, { recursive: true, force: true });
  }
});
