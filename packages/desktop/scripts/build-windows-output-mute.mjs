import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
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

export function parseDumpbinDependents(stdout) {
  const dlls = [];
  let inDependencies = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^Image has the following dependencies:/i.test(line)) {
      inDependencies = true;
      continue;
    }
    if (!inDependencies) {
      continue;
    }
    if (/^Summary$/i.test(line)) {
      break;
    }
    if (/\.dll$/i.test(line)) {
      dlls.push(line);
    }
  }

  return dlls;
}

export function assertStaticCrtImports(imports, binaryPath) {
  if (imports.length === 0) {
    throw new Error(`Expected ${binaryPath} to report OS DLL imports, got none`);
  }
  const dynamicCrtImports = imports.filter((dll) => DYNAMIC_CRT_DLL_PATTERN.test(dll));
  if (dynamicCrtImports.length > 0) {
    throw new Error(
      `Expected ${binaryPath} to link the CRT statically, but found dynamic CRT imports: ${dynamicCrtImports.join(", ")}`,
    );
  }
  return imports;
}

function findDumpbinExecutable() {
  const onPath = spawnSync("where.exe", ["dumpbin.exe"], { encoding: "utf8" });
  if (onPath.status === 0) {
    const candidate = onPath.stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
    if (candidate && existsSync(candidate.trim())) {
      return candidate.trim();
    }
  }

  const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const vswhere = path.join(programFilesX86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (existsSync(vswhere)) {
    const hostArch = process.arch === "arm64" ? "arm64" : "x64";
    const patterns = [
      `VC\\Tools\\MSVC\\**\\bin\\Host${hostArch}\\${hostArch}\\dumpbin.exe`,
      "VC\\Tools\\MSVC\\**\\bin\\Hostx64\\x64\\dumpbin.exe",
    ];
    for (const pattern of patterns) {
      const found = spawnSync(vswhere, ["-latest", "-products", "*", "-find", pattern], {
        encoding: "utf8",
      });
      if (found.status === 0) {
        const candidate = found.stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
        if (candidate && existsSync(candidate.trim())) {
          return candidate.trim();
        }
      }
    }
  }

  throw new Error("Could not locate dumpbin.exe to verify static CRT imports");
}

function inspectStaticCrtBinary(binaryPath) {
  const dumpbin = findDumpbinExecutable();
  const result = spawnSync(dumpbin, ["/nologo", "/dependents", binaryPath], {
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `dumpbin /dependents failed for ${binaryPath} (code ${result.status}): ${
        result.stderr?.trim() || result.stdout?.trim() || "<empty>"
      }`,
    );
  }
  return assertStaticCrtImports(parseDumpbinDependents(result.stdout ?? ""), binaryPath);
}

function runStep(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    env,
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
  // Pass an absolute CARGO_TARGET_DIR so relative caller values match staging even with cwd = crateDir.
  const cargoEnv = { ...process.env, CARGO_TARGET_DIR: targetRoot };

  if (plan.installTargets && plan.targets.length > 0) {
    const targetTriples = plan.targets.map((entry) => entry.target);
    console.log(`[output-mute] ensuring Rust targets: ${targetTriples.join(", ")}`);
    runStep("rustup", ["target", "add", ...targetTriples], crateDir, cargoEnv);
  }

  if (plan.runTests) {
    console.log("[output-mute] running Rust unit tests");
    runStep("cargo", ["test", "--locked"], crateDir, cargoEnv);
  }

  const outputs = [];
  for (const { arch, target } of plan.targets) {
    console.log(`[output-mute] building ${BINARY_NAME} for win32-${arch} (${target})`);
    // Run Cargo inside `crateDir` so `.cargo/config.toml` (`+crt-static`) is always picked up.
    runStep("cargo", ["build", "--release", "--locked", "--target", target], crateDir, cargoEnv);

    const builtBinary = path.join(targetRoot, target, "release", BINARY_NAME);
    if (!existsSync(builtBinary)) {
      throw new Error(`Expected built helper binary at ${builtBinary}`);
    }

    const stagedDir = path.join(crateDir, "dist", `win32-${arch}`);
    const stagedBinary = path.join(stagedDir, BINARY_NAME);
    mkdirSync(stagedDir, { recursive: true });
    copyFileSync(builtBinary, stagedBinary);

    const imports = inspectStaticCrtBinary(stagedBinary);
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
