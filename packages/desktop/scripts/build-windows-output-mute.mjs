import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WINDOWS_TARGETS = {
  x64: "x86_64-pc-windows-msvc",
  arm64: "aarch64-pc-windows-msvc",
};

const DYNAMIC_CRT_DLL_PATTERN = /^(vcruntime|msvcp|concrt|ucrtbase|api-ms-win-crt-)/i;
const BINARY_NAME = "paseo-output-mute.exe";
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CRATE_DIR = path.resolve(SCRIPT_DIR, "..", "native", "output-mute");

export function parseBuildArgs(argv) {
  let arch = "all";
  let installTargets = false;
  let runTests = false;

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
    if (arg === "--install-targets") {
      installTargets = true;
      continue;
    }
    if (arg === "--test") {
      runTests = true;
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

  return {
    installTargets,
    runTests,
    targets: arches.map((entry) => ({
      arch: entry,
      target: WINDOWS_TARGETS[entry],
    })),
  };
}

export function listPeImportDlls(buffer) {
  if (buffer.length < 0x40 || buffer[0] !== 0x4d || buffer[1] !== 0x5a) {
    throw new Error("Invalid PE header: missing MZ signature");
  }
  const peOffset = buffer.readUInt32LE(0x3c);
  if (
    peOffset + 24 > buffer.length ||
    buffer[peOffset] !== 0x50 ||
    buffer[peOffset + 1] !== 0x45 ||
    buffer[peOffset + 2] !== 0x00 ||
    buffer[peOffset + 3] !== 0x00
  ) {
    throw new Error("Invalid PE header: missing PE signature");
  }

  const numberOfSections = buffer.readUInt16LE(peOffset + 6);
  const sizeOfOptionalHeader = buffer.readUInt16LE(peOffset + 20);
  const optOffset = peOffset + 24;
  const magic = buffer.readUInt16LE(optOffset);
  if (magic !== 0x20b && magic !== 0x10b) {
    throw new Error(`Unsupported PE optional header magic: 0x${magic.toString(16)}`);
  }

  const dataDirOffset = optOffset + (magic === 0x20b ? 112 : 96);
  const importRva = buffer.readUInt32LE(dataDirOffset + 8);
  const importSize = buffer.readUInt32LE(dataDirOffset + 12);
  if (importRva === 0 || importSize === 0) {
    return [];
  }

  const sections = [];
  const sectionsOffset = optOffset + sizeOfOptionalHeader;
  for (let i = 0; i < numberOfSections; i += 1) {
    const entryOffset = sectionsOffset + i * 40;
    sections.push({
      virtualSize: buffer.readUInt32LE(entryOffset + 8),
      virtualAddress: buffer.readUInt32LE(entryOffset + 12),
      sizeOfRawData: buffer.readUInt32LE(entryOffset + 16),
      pointerToRawData: buffer.readUInt32LE(entryOffset + 20),
    });
  }

  function rvaToOffset(rva) {
    for (const section of sections) {
      const span = Math.max(section.virtualSize, section.sizeOfRawData);
      if (rva >= section.virtualAddress && rva < section.virtualAddress + span) {
        return section.pointerToRawData + (rva - section.virtualAddress);
      }
    }
    throw new Error(`Could not map PE RVA 0x${rva.toString(16)} to file offset`);
  }

  const dlls = [];
  let descOffset = rvaToOffset(importRva);
  while (descOffset + 20 <= buffer.length) {
    const originalFirstThunk = buffer.readUInt32LE(descOffset);
    const nameRva = buffer.readUInt32LE(descOffset + 12);
    const firstThunk = buffer.readUInt32LE(descOffset + 16);
    if (originalFirstThunk === 0 && nameRva === 0 && firstThunk === 0) {
      break;
    }
    const nameOffset = rvaToOffset(nameRva);
    const nulOffset = buffer.indexOf(0, nameOffset);
    if (nulOffset === -1) {
      throw new Error("Unterminated PE import DLL name");
    }
    dlls.push(buffer.subarray(nameOffset, nulOffset).toString("ascii"));
    descOffset += 20;
  }
  return dlls;
}

export function assertStaticCrtBinary(binaryPath) {
  const imports = listPeImportDlls(readFileSync(binaryPath));
  const dynamicCrtImports = imports.filter((dll) => DYNAMIC_CRT_DLL_PATTERN.test(dll));
  if (dynamicCrtImports.length > 0) {
    throw new Error(
      `Expected ${binaryPath} to link the CRT statically, but found dynamic CRT imports: ${dynamicCrtImports.join(", ")}`,
    );
  }
  return imports;
}

function runStep(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

export function buildWindowsOutputMuteHelpers(plan, options = {}) {
  const crateDir = options.crateDir ?? CRATE_DIR;
  const targetRoot = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(crateDir, "target");

  if (plan.installTargets && plan.targets.length > 0) {
    const targetTriples = plan.targets.map((entry) => entry.target);
    console.log(`[output-mute] ensuring Rust targets: ${targetTriples.join(", ")}`);
    runStep("rustup", ["target", "add", ...targetTriples], crateDir);
  }

  if (plan.runTests) {
    console.log("[output-mute] running Rust unit tests");
    runStep("cargo", ["test", "--locked"], crateDir);
  }

  const outputs = [];
  for (const { arch, target } of plan.targets) {
    console.log(`[output-mute] building ${BINARY_NAME} for win32-${arch} (${target})`);
    // Run Cargo inside `crateDir` so `.cargo/config.toml` (`+crt-static`) is always picked up.
    runStep("cargo", ["build", "--release", "--locked", "--target", target], crateDir);

    const builtBinary = path.join(targetRoot, target, "release", BINARY_NAME);
    if (!existsSync(builtBinary)) {
      throw new Error(`Expected built helper binary at ${builtBinary}`);
    }

    const stagedDir = path.join(crateDir, "dist", `win32-${arch}`);
    const stagedBinary = path.join(stagedDir, BINARY_NAME);
    mkdirSync(stagedDir, { recursive: true });
    copyFileSync(builtBinary, stagedBinary);

    const imports = assertStaticCrtBinary(stagedBinary);
    const sizeKb = (statSync(stagedBinary).size / 1024).toFixed(1);
    console.log(
      `[output-mute] staged ${stagedBinary} (${sizeKb} KiB; imports: ${imports.join(", ")})`,
    );
    outputs.push({ arch, target, stagedBinary, imports });
  }
  return outputs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const plan = parseBuildArgs(process.argv.slice(2));
  buildWindowsOutputMuteHelpers(plan);
}
