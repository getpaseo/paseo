import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const project = path.join(root, "packages/app/gpui");
const action = process.argv[2] ?? "run";
const extra = process.argv.slice(3);
const artifacts = path.join(root, ".artifacts/gpui");
const localRuntimePackages = ["cli", "codegen", "core", "hermes", "v8"];
const gpuiCli = "node_modules/@react-native-gpui/cli/bin/react-native-gpui.js";
const sourceBundle = path.join(artifacts, "paseo.bundle");
const v8FetchBinariesScript = "node_modules/@react-native-gpui/v8/scripts/fetch-binaries.mjs";
process.env.RN_GPUI_JS_ENGINE ??= "v8";
mkdirSync(artifacts, { recursive: true });

function run(command, args, env = {}) {
  const result = spawnSync(command, args, {
    cwd: project,
    stdio: "inherit",
    env: {
      ...process.env,
      PASEO_RENDERER: "gpui",
      RN_GPUI_JS_ENGINE: process.env.RN_GPUI_JS_ENGINE ?? "v8",
      CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "4",
      ...env,
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function parseLocalInstallArg(args) {
  let localRepo = process.env.PASEO_GPUI_LOCAL?.trim() || "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--local") {
      localRepo = args[++i] ?? "";
      if (!localRepo) throw new Error("--local requires a path to a react-native-gpui checkout");
    } else if (arg.startsWith("--local=")) {
      localRepo = arg.slice("--local=".length);
    } else {
      throw new Error(`Unknown gpui:install argument: ${arg}`);
    }
  }
  return localRepo ? path.resolve(localRepo) : null;
}

function installLocalRuntime(localRepo) {
  for (const name of localRuntimePackages) {
    const manifestPath = path.join(localRepo, "packages", name, "package.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`Missing local package manifest: ${manifestPath}`);
    }
  }

  const stage = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-local-"));
  try {
    for (const name of localRuntimePackages) {
      const pkgDir = path.join(localRepo, "packages", name);
      const output = execFileSync("npm", ["pack", "--json", "--pack-destination", stage], {
        cwd: pkgDir,
        encoding: "utf8",
        shell: process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const [packed] = JSON.parse(output);
      if (!packed?.filename) {
        throw new Error(`npm pack produced no tarball for local package ${name}`);
      }
      const destDir = path.join(project, "node_modules", "@react-native-gpui", name);
      rmSync(destDir, { recursive: true, force: true });
      mkdirSync(destDir, { recursive: true });
      execFileSync(
        "tar",
        ["-xzf", path.join(stage, packed.filename), "--strip-components=1", "-C", destDir],
        { stdio: "inherit" },
      );
      process.stdout.write(`Installed local @react-native-gpui/${name} from ${pkgDir}\n`);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// The engine the autolink manifest selected, through the same loader the GPUI CLI uses.
function jsEngineBundle() {
  const appRequire = createRequire(path.join(project, "package.json"));
  return appRequire("@react-native-gpui/core/js-engine.js").activeJsEngineBundle(project);
}

// Where the engine's compiled bundle goes, or null when the engine runs source.
function compiledBundlePath() {
  const engine = jsEngineBundle();
  if (typeof engine?.compile !== "function") return null;
  return path.join(artifacts, `paseo${engine.bundleExtension}`);
}

function isProductionBundle(args) {
  const dev = args.indexOf("--dev");
  return args.includes("--dev=false") || (dev !== -1 && args[dev + 1] === "false");
}

function isSupportedV8Host() {
  return (
    (process.platform === "darwin" && process.arch === "arm64") ||
    (process.platform === "linux" && process.arch === "x64")
  );
}

function ensureV8Binaries() {
  if (!isSupportedV8Host()) return;
  if (!existsSync(path.join(project, v8FetchBinariesScript))) return;
  run("node", [v8FetchBinariesScript]);
  run("node", [v8FetchBinariesScript, "--verify"]);
}

// Compiling engines (such as Hermes) produce a bytecode bundle in production;
// source engines (such as V8) run the Metro JavaScript source bundle directly.
function compileBundle() {
  const output = compiledBundlePath();
  if (!output) {
    rmSync(path.join(artifacts, "paseo.hbc"), { force: true });
    return;
  }
  rmSync(output, { force: true });
  if (!isProductionBundle(extra)) return;
  const activeEngine = createRequire(path.join(project, "package.json"))(
    "@react-native-gpui/core/js-engine.js",
  ).activeJsEngine(project);
  const engineFetchScript = activeEngine?.bundle
    ? path.resolve(path.dirname(activeEngine.bundle), "..", "scripts/fetch-binaries.mjs")
    : null;
  if (engineFetchScript && existsSync(engineFetchScript)) {
    run("node", [engineFetchScript]);
  }
  jsEngineBundle().compile({ input: sourceBundle, output, dev: false });
}

function runtimeBundlePath() {
  const compiled = compiledBundlePath();
  return compiled && existsSync(compiled) ? compiled : sourceBundle;
}

if (action === "install") {
  const localRepo = parseLocalInstallArg(extra);
  run("npm", ["ci", "--workspaces=false"]);
  if (localRepo) installLocalRuntime(localRepo);
  ensureV8Binaries();
} else if (action === "bundle") {
  // The autolink manifest selects the JS engine, and the engine sets Metro's
  // transform profile, so autolink has to run before Metro.
  run("node", [gpuiCli, "autolink"]);
  run("node", [
    "node_modules/react-native/cli.js",
    "bundle",
    "--platform",
    "desktop",
    "--entry-file",
    "index.js",
    "--config",
    "desktop/metro.config.js",
    "--bundle-output",
    sourceBundle,
    "--sourcemap-output",
    path.join(artifacts, "paseo.bundle.map"),
    "--assets-dest",
    path.join(artifacts, "assets"),
    "--max-workers",
    "2",
    ...extra,
  ]);
  const map = JSON.parse(readFileSync(path.join(artifacts, "paseo.bundle.map"), "utf8"));
  const sources = map.sections
    ? map.sections.flatMap((section) => section.map.sources)
    : map.sources;
  if (sources.some((source) => source.includes("/react-native-webview/")))
    throw new Error("GPUI bundle must not include WebView modules");
  for (const route of [
    "src/app/_layout.tsx",
    "src/app/open-project.tsx",
    "src/app/h/[serverId]/workspace/[workspaceId]/index.tsx",
  ]) {
    if (!sources.some((source) => source.endsWith(route)))
      throw new Error(`GPUI bundle is missing Paseo route: ${route}`);
  }
  compileBundle();
} else if (action === "build" || action === "run") {
  ensureV8Binaries();
  run(process.execPath, [fileURLToPath(import.meta.url), "bundle", "--dev", "false"]);
  run("cargo", [action, "--manifest-path", "desktop/Cargo.toml", ...extra], {
    RN_GPUI_AUTOLINK_MANIFEST: path.join(project, "desktop/autolink/autolink.json"),
    RN_GPUI_AUTOLINK_CMAKE: path.join(project, "desktop/autolink/autolink.cmake"),
    RN_GPUI_DEV_MODE: "0",
    RN_GPUI_ASSETS_DIR: path.join(artifacts, "assets/assets"),
    RN_GPUI_BUNDLE: runtimeBundlePath(),
  });
} else if (action === "package-linux") {
  if (process.platform !== "linux") {
    throw new Error("gpui:package-linux only runs on Linux");
  }
  let outDir = path.join(artifacts, "linux/dist");
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i];
    if (arg === "--out") {
      outDir = path.resolve(extra[++i] ?? "");
      if (!extra[i]) throw new Error("--out requires an output directory");
    } else if (arg.startsWith("--out=")) {
      outDir = path.resolve(arg.slice("--out=".length));
    } else {
      throw new Error(`Unknown gpui:package-linux argument: ${arg}`);
    }
  }
  ensureV8Binaries();
  run(process.execPath, [fileURLToPath(import.meta.url), "bundle", "--dev", "false"]);
  run("cargo", ["build", "--manifest-path", "desktop/Cargo.toml", "--release"], {
    RN_GPUI_AUTOLINK_MANIFEST: path.join(project, "desktop/autolink/autolink.json"),
    RN_GPUI_AUTOLINK_CMAKE: path.join(project, "desktop/autolink/autolink.cmake"),
    RN_GPUI_DEV_MODE: "0",
    RN_GPUI_PACKAGING: "1",
    RN_GPUI_ASSETS_DIR: path.join(artifacts, "assets/assets"),
    RN_GPUI_BUNDLE: runtimeBundlePath(),
  });

  const { runtimeLibraries, targetProfileDir } = await import(
    pathToFileURL(path.join(project, "node_modules/@react-native-gpui/cli/src/package-desktop.js"))
      .href
  );
  const crateDir = path.join(project, "desktop");
  const binaryName = "react-native-gpui-paseo-gpui";
  const builtBinary = path.join(targetProfileDir(crateDir, "release"), binaryName);
  if (!existsSync(builtBinary)) {
    throw new Error(`Release GPUI binary not found: ${builtBinary}`);
  }

  const archLabel = process.arch === "arm64" ? "arm64" : "x64";
  const packageName = `paseo-gpui-linux-${archLabel}`;
  const archiveName = `paseo-gpui-nightly-linux-${archLabel}.tar.gz`;
  const stageRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-linux-pkg-"));
  const verifyRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-linux-verify-"));
  try {
    const pkgDir = path.join(stageRoot, packageName);
    const binDir = path.join(pkgDir, "bin");
    const libDir = path.join(pkgDir, "lib");
    const resourceDir = path.join(libDir, binaryName);
    mkdirSync(binDir, { recursive: true });
    mkdirSync(resourceDir, { recursive: true });

    const stagedBinary = path.join(binDir, binaryName);
    cpSync(builtBinary, stagedBinary);
    try {
      execFileSync("strip", ["--strip-unneeded", stagedBinary], { stdio: "inherit" });
    } catch {
      process.stdout.write("strip unavailable; keeping unstripped Linux binary\n");
    }

    const libraries = runtimeLibraries(project, {
      os: "linux",
      arch: process.arch,
      release: true,
    });
    const shippedLibNames = new Set();
    for (const library of libraries) {
      const name = path.basename(library);
      shippedLibNames.add(name);
      cpSync(library, path.join(libDir, name), { dereference: true });
      process.stdout.write(`shipping library ${name}\n`);
    }
    if (!shippedLibNames.has("libv8.so")) {
      throw new Error("Expected libv8.so in Linux GPUI runtime libraries");
    }

    const bundleDest = path.join(resourceDir, "index.bundle");
    cpSync(runtimeBundlePath(), bundleDest);
    const assetsSource = path.join(artifacts, "assets/assets");
    if (existsSync(assetsSource)) {
      cpSync(assetsSource, path.join(resourceDir, "assets"), { recursive: true });
    }

    const launcherPath = path.join(pkgDir, "paseo-gpui");
    writeFileSync(
      launcherPath,
      [
        "#!/bin/sh",
        "set -eu",
        'HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
        `exec "$HERE/bin/${binaryName}" "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    mkdirSync(outDir, { recursive: true });
    const archivePath = path.join(outDir, archiveName);
    rmSync(archivePath, { force: true });
    execFileSync("tar", ["-czf", archivePath, "-C", stageRoot, packageName], {
      stdio: "inherit",
    });

    // Smoke-check the extracted archive layout and dynamic library resolution.
    execFileSync("tar", ["-xzf", archivePath, "-C", verifyRoot], { stdio: "inherit" });
    const extracted = path.join(verifyRoot, packageName);
    const extractedBinary = path.join(extracted, "bin", binaryName);
    for (const required of [
      path.join(extracted, "paseo-gpui"),
      extractedBinary,
      path.join(extracted, "lib/libv8.so"),
      path.join(extracted, "lib", binaryName, "index.bundle"),
    ]) {
      if (!existsSync(required)) {
        throw new Error(`Extracted Linux package missing required file: ${required}`);
      }
    }
    const lddOut = execFileSync("ldd", [extractedBinary], { encoding: "utf8" });
    const missing = lddOut.split("\n").filter((line) => line.includes("not found"));
    if (missing.length > 0) {
      throw new Error(`Missing shared libraries in packaged Linux binary:\n${missing.join("\n")}`);
    }
    const v8Line = lddOut.split("\n").find((line) => line.includes("libv8.so"));
    const v8Match = v8Line?.match(/=>\s+(\S+)/);
    const expectedV8 = realpathSync(path.join(extracted, "lib/libv8.so"));
    if (!v8Match || realpathSync(v8Match[1]) !== expectedV8) {
      throw new Error(`libv8.so did not resolve from packaged lib/: ${v8Line ?? "missing"}`);
    }
    if (lddOut.includes(root)) {
      throw new Error(`Packaged Linux binary still resolves libraries from build tree:\n${lddOut}`);
    }
    process.stdout.write(`Packaged and verified Linux archive: ${archivePath}\n`);
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
    rmSync(verifyRoot, { recursive: true, force: true });
  }
} else {
  throw new Error(`Unknown GPUI action: ${action}`);
}
