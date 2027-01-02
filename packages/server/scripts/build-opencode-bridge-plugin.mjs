import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";

import { build } from "esbuild";
import { getServerRuntimeAsset, SERVER_PACKAGE_ROOT } from "./runtime-assets.mjs";

const bridgeAssets = [
  getServerRuntimeAsset("opencode-bridge-v1"),
  getServerRuntimeAsset("opencode-bridge-v2"),
];
const stateAsset = getServerRuntimeAsset("opencode-bridge-v2-state");

for (const asset of bridgeAssets) {
  const sourcePath = path.resolve(SERVER_PACKAGE_ROOT, asset.source);
  const outputPath = path.resolve(SERVER_PACKAGE_ROOT, asset.destination);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await build({
    entryPoints: [sourcePath],
    bundle: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    target: "es2022",
    outfile: outputPath,
  });
}

const stateSourcePath = path.resolve(SERVER_PACKAGE_ROOT, stateAsset.source);
const stateOutputPath = path.resolve(SERVER_PACKAGE_ROOT, stateAsset.destination);
await mkdir(path.dirname(stateOutputPath), { recursive: true });
await copyFile(stateSourcePath, stateOutputPath);
