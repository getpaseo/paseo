// Single manifest of shipped non-tsc runtime assets for `@getpaseo/server`.
//
// Build placement (`build:lib`, `build:scripts`, and the dedicated asset build scripts),
// Nix/Docker runtime tracing (`scripts/trace-daemon.mjs`), and published dependency
// auditing (`scripts/published-package-deps.mjs`) all read from this manifest so asset
// lists cannot drift across channels.
//
// Usage: node scripts/runtime-assets.mjs copy [lib|scripts]

import { copyFile, cp, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { isMainModule } from "../../../scripts/is-main-module.mjs";

export const SERVER_PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");

/**
 * Shipped non-tsc runtime files and directories for `@getpaseo/server`.
 *
 * Paths are POSIX-relative to `packages/server/`.
 * - `reader`:
 *   - `"in-process"` — read by the server via fs APIs (may live in an archive or bundle)
 *   - `"on-disk"` — opened directly by child processes or external tools (must be on disk)
 * - `placement`:
 *   - `"copy-lib"` — copied directly during `build:lib`
 *   - `"copy-scripts"` — copied directly during `build:scripts`
 *   - `"build-script"` — produced by a dedicated script during `build:lib`
 *   - `"package-root"` — shipped directly from the package root
 */
export const SERVER_RUNTIME_ASSETS = Object.freeze([
  Object.freeze({
    id: "skills",
    source: "../../skills",
    destination: "dist/server/skills",
    kind: "directory",
    reader: "in-process",
    placement: "copy-lib",
    trace: true,
    auditCode: false,
  }),
  Object.freeze({
    id: "builtin-plugins",
    source: "../../plugins",
    destination: "dist/server/builtin-plugins",
    kind: "directory",
    reader: "on-disk",
    placement: "build-script",
    trace: true,
    auditCode: true,
  }),
  Object.freeze({
    id: "terminal-worker",
    source: "src/terminal/terminal-worker-process.ts",
    destination: "dist/server/terminal-worker",
    kind: "directory",
    reader: "in-process",
    placement: "build-script",
    trace: true,
    auditCode: false,
  }),
  Object.freeze({
    id: "terminal-shell-integration",
    source: "src/terminal/shell-integration",
    destination: "dist/server/terminal/shell-integration",
    // Mirror for tsconfig.scripts.json's compiled copy under dist/src/terminal/.
    extraDestinations: Object.freeze(["dist/src/terminal/shell-integration"]),
    kind: "directory",
    reader: "in-process",
    placement: "copy-lib",
    trace: true,
    auditCode: false,
  }),
  Object.freeze({
    id: "ghostty-vt-wasm",
    source: "src/terminal/ghostty-vt/wasm",
    destination: "dist/server/terminal/ghostty-vt/wasm",
    // Mirror for tsconfig.scripts.json's compiled copy under dist/src/terminal/.
    extraDestinations: Object.freeze(["dist/src/terminal/ghostty-vt/wasm"]),
    kind: "directory",
    reader: "in-process",
    placement: "copy-lib",
    trace: true,
    auditCode: false,
  }),
  Object.freeze({
    id: "ts-extension-loader",
    source: "src/server/internal-process/internal/ts-extension-loader.mjs",
    destination: "dist/server/server/internal-process/internal/ts-extension-loader.mjs",
    kind: "file",
    reader: "in-process",
    placement: "copy-lib",
    trace: true,
    auditCode: true,
  }),
  Object.freeze({
    id: "silero-vad-model",
    source: "src/server/speech/providers/local/sherpa/assets/silero_vad.onnx",
    destination: "dist/server/server/speech/providers/local/sherpa/assets/silero_vad.onnx",
    kind: "file",
    reader: "in-process",
    placement: "copy-lib",
    trace: true,
    auditCode: false,
  }),
  Object.freeze({
    id: "opencode-bridge-v1",
    source: "src/server/agent/providers/opencode/bridge-plugin.mjs",
    destination: "dist/server/server/agent/providers/opencode/bridge-plugin.bundle.mjs",
    kind: "file",
    reader: "in-process",
    placement: "build-script",
    trace: true,
    auditCode: true,
  }),
  Object.freeze({
    id: "opencode-bridge-v2",
    source: "src/server/agent/providers/opencode/v2/bridge-plugin.mjs",
    destination: "dist/server/server/agent/providers/opencode/v2/bridge-plugin.bundle.mjs",
    kind: "file",
    reader: "in-process",
    placement: "build-script",
    trace: true,
    auditCode: true,
  }),
  Object.freeze({
    id: "opencode-bridge-v2-state",
    source: "src/server/agent/providers/opencode/v2/state.mjs",
    destination: "dist/server/server/agent/providers/opencode/v2/state.mjs",
    kind: "file",
    reader: "in-process",
    placement: "build-script",
    trace: true,
    auditCode: true,
  }),
  Object.freeze({
    id: "mcp-stdio-socket-bridge-cli",
    source: "scripts/mcp-stdio-socket-bridge-cli.mjs",
    destination: "dist/scripts/mcp-stdio-socket-bridge-cli.mjs",
    kind: "file",
    reader: "on-disk",
    placement: "copy-scripts",
    trace: false,
    auditCode: true,
  }),
  Object.freeze({
    id: "env-example",
    source: ".env.example",
    destination: ".env.example",
    kind: "file",
    reader: "in-process",
    placement: "package-root",
    trace: true,
    auditCode: false,
  }),
]);

const ASSETS_BY_ID = new Map(SERVER_RUNTIME_ASSETS.map((asset) => [asset.id, asset]));

export function getServerRuntimeAsset(id) {
  const asset = ASSETS_BY_ID.get(id);
  if (!asset) {
    throw new Error(`Unknown server runtime asset: ${JSON.stringify(id)}`);
  }
  return asset;
}

export async function copyServerRuntimeAssets(
  stage = "lib",
  { packageRoot = SERVER_PACKAGE_ROOT } = {},
) {
  if (stage !== "lib" && stage !== "scripts") {
    throw new Error(`Unsupported runtime asset copy stage: ${JSON.stringify(stage)}`);
  }
  const placement = `copy-${stage}`;
  const assets = SERVER_RUNTIME_ASSETS.filter((asset) => asset.placement === placement);

  for (const asset of assets) {
    const sourcePath = path.resolve(packageRoot, asset.source);
    const sourceInfo = await stat(sourcePath);
    if (asset.kind === "directory" && !sourceInfo.isDirectory()) {
      throw new Error(`Expected directory source for ${asset.id}: ${sourcePath}`);
    }
    if (asset.kind === "file" && !sourceInfo.isFile()) {
      throw new Error(`Expected file source for ${asset.id}: ${sourcePath}`);
    }

    const targets = [asset.destination, ...(asset.extraDestinations ?? [])];
    for (const relTarget of targets) {
      const targetPath = path.resolve(packageRoot, relTarget);
      if (asset.kind === "directory") {
        await rm(targetPath, { recursive: true, force: true });
        await mkdir(path.dirname(targetPath), { recursive: true });
        await cp(sourcePath, targetPath, { recursive: true });
      } else {
        await mkdir(path.dirname(targetPath), { recursive: true });
        await copyFile(sourcePath, targetPath);
      }
    }
  }
}

export function getDaemonTraceAssetInputs({ serverPrefix = "packages/server" } = {}) {
  return SERVER_RUNTIME_ASSETS.filter((asset) => asset.trace).map((asset) => {
    const target = `${serverPrefix}/${asset.destination}`;
    return asset.kind === "directory" ? `${target}/**` : target;
  });
}

export function getPublishedServerCodeAssetSources({ serverDir = SERVER_PACKAGE_ROOT } = {}) {
  const files = [];
  const directories = [];
  for (const asset of SERVER_RUNTIME_ASSETS) {
    if (!asset.auditCode) continue;
    const resolved = path.resolve(serverDir, asset.source);
    if (asset.kind === "directory") {
      directories.push(resolved);
    } else {
      files.push(resolved);
    }
  }
  return { files, directories };
}

async function runCli(argv) {
  const [command, stage = "lib"] = argv;
  if (command !== "copy") {
    throw new Error(
      `Unsupported command ${JSON.stringify(command)}. Usage: node scripts/runtime-assets.mjs copy [lib|scripts]`,
    );
  }
  await copyServerRuntimeAssets(stage);
}

if (isMainModule(import.meta.url)) {
  await runCli(process.argv.slice(2));
}
