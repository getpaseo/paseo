import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WINDOWS_TARGETS = {
  x64: "x86_64-pc-windows-msvc",
  arm64: "aarch64-pc-windows-msvc",
};

const BINARY_NAME = "paseo-output-mute.exe";
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CRATE_DIR = path.resolve(SCRIPT_DIR, "..", "native", "output-mute");

export function parseBuildArgs(argv) {
  let arch = "all";
  let targetOverride = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--arch") {
      arch = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (arg?.startsWith("--arch=")) {
      arch = arg.slice("--arch=".length);
      continue;
    }
    if (arg === "--target") {
      targetOverride = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (arg?.startsWith("--target=")) {
      targetOverride = arg.slice("--target=".length);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  const arches = arch === "all" ? Object.keys(WINDOWS_TARGETS) : [arch];
  for (const entry of arches) {
    if (!(entry in WINDOWS_TARGETS)) {
      throw new Error(`Unsupported Windows architecture: ${entry} (expected x64, arm64, or all)`);
    }
  }
  if (targetOverride !== null) {
    if (!targetOverride.trim()) {
      throw new Error("--target requires a non-empty Rust target triple");
    }
    if (arches.length !== 1) {
      throw new Error("--target can only be used with a single --arch (x64 or arm64)");
    }
  }

  return arches.map((entry) => ({
    arch: entry,
    target: targetOverride ?? WINDOWS_TARGETS[entry],
  }));
}

export function buildWindowsOutputMuteHelpers(plan, options = {}) {
  const crateDir = options.crateDir ?? CRATE_DIR;
  const manifestPath = path.join(crateDir, "Cargo.toml");
  const targetRoot = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(crateDir, "target");

  const outputs = [];
  for (const { arch, target } of plan) {
    const cargoArgs = [
      "build",
      "--release",
      "--locked",
      "--manifest-path",
      manifestPath,
      "--target",
      target,
    ];
    console.log(`[output-mute] building ${BINARY_NAME} for win32-${arch} (${target})`);
    const result = spawnSync("cargo", cargoArgs, {
      stdio: "inherit",
      env: process.env,
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      throw new Error(`cargo build failed for ${target} with exit code ${result.status}`);
    }

    const builtBinary = path.join(targetRoot, target, "release", BINARY_NAME);
    if (!existsSync(builtBinary)) {
      throw new Error(`Expected built helper binary at ${builtBinary}`);
    }

    const stagedDir = path.join(crateDir, "dist", `win32-${arch}`);
    const stagedBinary = path.join(stagedDir, BINARY_NAME);
    mkdirSync(stagedDir, { recursive: true });
    copyFileSync(builtBinary, stagedBinary);
    const sizeKb = (statSync(stagedBinary).size / 1024).toFixed(1);
    console.log(`[output-mute] staged ${stagedBinary} (${sizeKb} KiB)`);
    outputs.push({ arch, target, stagedBinary });
  }
  return outputs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const plan = parseBuildArgs(process.argv.slice(2));
  buildWindowsOutputMuteHelpers(plan);
}
