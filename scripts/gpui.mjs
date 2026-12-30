import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMainModule } from "./is-main-module.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const project = path.join(root, "packages/app/gpui");
const desktopAssetsDir = path.join(root, "packages/desktop/assets");
const localRuntimePackages = ["cli", "codegen", "core", "hermes", "v8"];
const gpuiCli = "node_modules/@react-native-gpui/cli/bin/react-native-gpui.js";
const v8FetchBinariesScript = "node_modules/@react-native-gpui/v8/scripts/fetch-binaries.mjs";

export const LINUX_APP_ID = "sh.paseo.gpui";
export const LINUX_DESKTOP_ENTRY_NAME = `${LINUX_APP_ID}.desktop`;
export const LINUX_HICOLOR_ICONS = [
  { source: "32x32.png", size: "32x32" },
  { source: "64x64.png", size: "64x64" },
  { source: "128x128.png", size: "128x128" },
  { source: "128x128@2x.png", size: "256x256" },
  { source: "icon.png", size: "512x512" },
];

export function readConfiguredUrlSchemes(repoRoot = root) {
  const desktopJsonPath = path.join(repoRoot, "packages/app/gpui/desktop/desktop.json");
  const desktopJson = JSON.parse(readFileSync(desktopJsonPath, "utf8"));
  if (!Array.isArray(desktopJson.urlSchemes)) {
    return [];
  }
  return desktopJson.urlSchemes
    .filter((scheme) => typeof scheme === "string")
    .map((scheme) => scheme.trim())
    .filter((scheme) => scheme.length > 0);
}

function formatLinuxMimeTypeLine(urlSchemes) {
  if (urlSchemes.length === 0) {
    return null;
  }
  return `MimeType=${urlSchemes.map((scheme) => `x-scheme-handler/${scheme};`).join("")}`;
}

export function renderLinuxDesktopEntry(urlSchemes = readConfiguredUrlSchemes()) {
  const mimeTypeLine = formatLinuxMimeTypeLine(urlSchemes);
  return `${[
    "[Desktop Entry]",
    "Type=Application",
    "Name=Paseo GPUI",
    "GenericName=AI Coding Agents",
    "Comment=Self-hosted daemon for AI coding agents",
    mimeTypeLine ? "Exec=paseo-gpui %u" : "Exec=paseo-gpui",
    `Icon=${LINUX_APP_ID}`,
    "Terminal=false",
    "Categories=Development;",
    ...(mimeTypeLine ? [mimeTypeLine] : []),
    `StartupWMClass=${LINUX_APP_ID}`,
  ].join("\n")}\n`;
}

export function renderLinuxLauncher(binaryName = "react-native-gpui-paseo-gpui") {
  return [
    "#!/bin/sh",
    "set -eu",
    'launcher="$(readlink -f -- "$0")"',
    `exec "$(dirname -- "$launcher")/${binaryName}" "$@"`,
    "",
  ].join("\n");
}

export function stageLinuxDesktopAssets(pkgDir, resourceDir, repoRoot = root) {
  const assetsDir = path.join(repoRoot, "packages/desktop/assets");
  const mainIconSource = path.join(assetsDir, "icon.png");
  if (!existsSync(mainIconSource)) {
    throw new Error(`Missing canonical desktop icon: ${mainIconSource}`);
  }
  cpSync(mainIconSource, path.join(resourceDir, "icon.png"));

  for (const { source, size } of LINUX_HICOLOR_ICONS) {
    const srcPath = path.join(assetsDir, source);
    if (!existsSync(srcPath)) {
      throw new Error(`Missing canonical desktop icon size ${size}: ${srcPath}`);
    }
    const destPath = path.join(pkgDir, "share/icons/hicolor", size, "apps", `${LINUX_APP_ID}.png`);
    mkdirSync(path.dirname(destPath), { recursive: true });
    cpSync(srcPath, destPath);
  }

  const desktopEntryPath = path.join(pkgDir, "share/applications", LINUX_DESKTOP_ENTRY_NAME);
  mkdirSync(path.dirname(desktopEntryPath), { recursive: true });
  writeFileSync(desktopEntryPath, renderLinuxDesktopEntry(readConfiguredUrlSchemes(repoRoot)));
}

/**
 * V8 can zero-copy mmap a JS bundle as an external one-byte string only when
 * every byte is 7-bit ASCII. Any byte >= 0x80 forces a two-byte copy into V8
 * old space (~2x bundle size in dirty heap).
 */
export function verifyAsciiBundle(bundlePath) {
  assert.ok(existsSync(bundlePath), `Missing GPUI JS bundle: ${bundlePath}`);
  const buffer = readFileSync(bundlePath);
  for (let offset = 0; offset < buffer.length; offset++) {
    const byte = buffer[offset];
    if (byte >= 0x80) {
      const start = Math.max(0, offset - 32);
      const end = Math.min(buffer.length, offset + 32);
      const snippet = buffer
        .subarray(start, end)
        .toString("utf8")
        .replace(/[\r\n\t]/g, " ");
      assert.fail(
        `GPUI JS bundle must be pure ASCII for zero-copy V8 mmap; found byte 0x${byte.toString(16).toUpperCase()} at offset ${offset} in ${bundlePath}: ${JSON.stringify(snippet)}`,
      );
    }
  }
  return buffer.length;
}

export function verifyLinuxDesktopAssets(extractedDir, binaryName, repoRoot = root) {
  const assetsDir = path.join(repoRoot, "packages/desktop/assets");
  const desktopEntryPath = path.join(extractedDir, "share/applications", LINUX_DESKTOP_ENTRY_NAME);
  if (!existsSync(desktopEntryPath)) {
    throw new Error(`Extracted Linux package missing desktop entry: ${desktopEntryPath}`);
  }
  const desktopEntry = readFileSync(desktopEntryPath, "utf8");
  const mimeTypeLine = formatLinuxMimeTypeLine(readConfiguredUrlSchemes(repoRoot));
  for (const expectedLine of [
    "Name=Paseo GPUI",
    mimeTypeLine ? "Exec=paseo-gpui %u" : "Exec=paseo-gpui",
    ...(mimeTypeLine ? [mimeTypeLine] : []),
    `Icon=${LINUX_APP_ID}`,
    `StartupWMClass=${LINUX_APP_ID}`,
  ]) {
    if (!desktopEntry.split("\n").includes(expectedLine)) {
      throw new Error(`Desktop entry ${desktopEntryPath} missing line: ${expectedLine}`);
    }
  }

  const expectedIcons = [
    {
      source: path.join(assetsDir, "icon.png"),
      packaged: path.join(extractedDir, "lib", binaryName, "icon.png"),
    },
    ...LINUX_HICOLOR_ICONS.map(({ source, size }) => ({
      source: path.join(assetsDir, source),
      packaged: path.join(extractedDir, "share/icons/hicolor", size, "apps", `${LINUX_APP_ID}.png`),
    })),
  ];

  for (const { source, packaged } of expectedIcons) {
    if (!existsSync(packaged)) {
      throw new Error(`Extracted Linux package missing icon: ${packaged}`);
    }
    if (!readFileSync(packaged).equals(readFileSync(source))) {
      throw new Error(`Packaged Linux icon ${packaged} does not match canonical ${source}`);
    }
  }
}

async function loadGpuiDesktopConfig(projectRoot, platform) {
  const cliConfigPath = path.join(
    projectRoot,
    "node_modules/@react-native-gpui/cli/src/desktop-config.js",
  );
  if (!existsSync(cliConfigPath)) {
    throw new Error(
      `Missing @react-native-gpui/cli desktop-config loader at ${cliConfigPath}; run npm run gpui:install first`,
    );
  }
  const { loadDesktopConfig } = await import(pathToFileURL(cliConfigPath).href);
  return loadDesktopConfig(projectRoot, platform);
}

export async function resolveConfiguredAppIcon(projectRoot = project, platform = process.platform) {
  const { icon } = await loadGpuiDesktopConfig(projectRoot, platform);
  if (!icon) {
    throw new Error(`desktop.json does not configure an icon for ${platform}`);
  }
  const resolved = path.resolve(projectRoot, "desktop", icon);
  if (!existsSync(resolved)) {
    throw new Error(`desktop.json names an icon that does not exist: ${resolved}`);
  }
  return resolved;
}

const DOGFOOD_DSYM_NAME = "react-native-gpui-paseo-gpui.dSYM";
const DOGFOOD_SOURCE_MAP_NAME = "paseo.bundle.map";
const DOGFOOD_MANIFEST_NAME = "build-manifest.json";
const DOGFOOD_ENTITLEMENTS_PATH = path.join(project, "desktop/entitlements.mac.dogfood.plist");
const DOGFOOD_DEFAULT_DSYMS_KEEP = 3;
const DOGFOOD_FRAME_POINTER_FLAG = "-C force-frame-pointers=yes";
const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const MACHO_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function adhocResignMacosApp(
  resolvedApp,
  { entitlementsPath = path.join(project, "desktop/entitlements.mac.adhoc.plist") } = {},
) {
  execFileSync(
    "codesign",
    [
      "--force",
      "--sign",
      "-",
      "--options",
      "runtime",
      "--entitlements",
      entitlementsPath,
      resolvedApp,
    ],
    { stdio: "inherit" },
  );
}

export function appendRustflag(existing, flag) {
  const trimmed = typeof existing === "string" ? existing.trim() : "";
  if (!trimmed) {
    return flag;
  }
  const flagMatch = flag.match(/^-C\s+([^=]+)=(.+)$/);
  if (flagMatch) {
    const [, key, value] = flagMatch;
    const tokens = trimmed.split(/\s+/);
    let lastValue = null;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === "-C" && i + 1 < tokens.length) {
        const pair = tokens[i + 1];
        if (pair.startsWith(`${key}=`)) {
          lastValue = pair.slice(key.length + 1);
        }
        i += 1;
      } else if (token.startsWith(`-C${key}=`)) {
        lastValue = token.slice(`-C${key}=`.length);
      }
    }
    if (lastValue === value) {
      return trimmed;
    }
  } else if (trimmed.split(/\s+/).includes(flag)) {
    return trimmed;
  }
  return `${trimmed} ${flag}`;
}

function buildBaseEnv(env = process.env) {
  return {
    ...env,
    PASEO_RENDERER: "gpui",
    RN_GPUI_JS_ENGINE: env.RN_GPUI_JS_ENGINE ?? "v8",
    CARGO_BUILD_JOBS: env.CARGO_BUILD_JOBS ?? "4",
  };
}

export function buildDogfoodBuildEnv({
  env = process.env,
  targetDir,
  deploymentTarget = env.MACOSX_DEPLOYMENT_TARGET || "15.0",
} = {}) {
  return {
    ...buildBaseEnv(env),
    RN_GPUI_KEEP_SYMBOLS: "1",
    NODE_OPTIONS: env.NODE_OPTIONS ?? "--max-old-space-size=6144",
    MACOSX_DEPLOYMENT_TARGET: deploymentTarget,
    RUSTFLAGS: appendRustflag(env.RUSTFLAGS, DOGFOOD_FRAME_POINTER_FLAG),
    ...(targetDir ? { CARGO_TARGET_DIR: path.resolve(targetDir) } : {}),
  };
}

const TRAILING_SOURCE_MAP_COMMENT_PATTERN = /\r?\n\/\/# sourceMappingURL=[^\r\n]*\r?\n?$/;

function stripTrailingSourceMapComment(contents) {
  return contents.replace(TRAILING_SOURCE_MAP_COMMENT_PATTERN, "").replace(/\r?\n$/, "");
}

export function verifyBundleMatchesSourceMap(shippedBundlePath, mappedBundlePath) {
  if (!existsSync(shippedBundlePath)) {
    throw new Error(`Packaged GPUI JS bundle not found: ${shippedBundlePath}`);
  }
  if (!existsSync(mappedBundlePath)) {
    throw new Error(`Mapped GPUI JS bundle not found: ${mappedBundlePath}`);
  }
  const shipped = stripTrailingSourceMapComment(readFileSync(shippedBundlePath, "utf8"));
  const mapped = stripTrailingSourceMapComment(readFileSync(mappedBundlePath, "utf8"));
  if (shipped !== mapped) {
    throw new Error(
      `Packaged JS bundle (${shippedBundlePath}) does not match the bundle used to generate paseo.bundle.map (${mappedBundlePath})`,
    );
  }
}

export function parseDwarfdumpUuid(output, preferredArch = "arm64") {
  const matches = [
    ...String(output ?? "").matchAll(
      /\bUUID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*\(([^)]+)\)/gi,
    ),
  ];
  if (matches.length === 0) {
    throw new Error(`Could not parse binary UUID from dwarfdump output: ${JSON.stringify(output)}`);
  }
  const preferred = matches.find((match) => match[2].trim().toLowerCase() === preferredArch);
  return (preferred ?? matches[0])[1].toUpperCase();
}

export function dogfoodShortSha(sha) {
  const normalized = typeof sha === "string" ? sha.trim() : "";
  if (!GIT_SHA_PATTERN.test(normalized)) {
    throw new Error(`Invalid git SHA for dogfood symbols: ${JSON.stringify(sha)}`);
  }
  return normalized.slice(0, 10).toLowerCase();
}

export function buildDogfoodManifest({
  sha,
  version,
  binaryUuid,
  createdAt = new Date().toISOString(),
}) {
  const normalizedSha = typeof sha === "string" ? sha.trim().toLowerCase() : "";
  if (!GIT_SHA_PATTERN.test(normalizedSha)) {
    throw new Error(`Invalid git SHA for dogfood symbols: ${JSON.stringify(sha)}`);
  }
  const normalizedVersion = validateGpuiAppVersion(version, "dogfood manifest version");
  const normalizedUuid = typeof binaryUuid === "string" ? binaryUuid.trim().toUpperCase() : "";
  if (!MACHO_UUID_PATTERN.test(normalizedUuid)) {
    throw new Error(`Invalid binaryUuid for dogfood manifest: ${JSON.stringify(binaryUuid)}`);
  }
  return {
    sha: normalizedSha,
    version: normalizedVersion,
    binaryUuid: normalizedUuid,
    createdAt,
  };
}

export function packDogfoodSymbolsArchive({ dsymPath, sourceMapPath, manifest, outDir }) {
  if (!existsSync(dsymPath)) {
    throw new Error(`Missing dogfood dSYM: ${dsymPath}`);
  }
  if (!existsSync(sourceMapPath)) {
    throw new Error(`Missing GPUI source map: ${sourceMapPath}`);
  }
  const validated = buildDogfoodManifest(manifest);
  const shortSha = dogfoodShortSha(validated.sha);
  const resolvedOut = path.resolve(outDir);
  mkdirSync(resolvedOut, { recursive: true });
  const archivePath = path.join(resolvedOut, `Paseo-GPUI-dogfood-symbols-${shortSha}.tar.gz`);

  const stageDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-dogfood-symbols-"));
  try {
    cpSync(dsymPath, path.join(stageDir, DOGFOOD_DSYM_NAME), {
      recursive: true,
      dereference: true,
    });
    cpSync(sourceMapPath, path.join(stageDir, DOGFOOD_SOURCE_MAP_NAME));
    writeFileSync(
      path.join(stageDir, DOGFOOD_MANIFEST_NAME),
      `${JSON.stringify(validated, null, 2)}\n`,
    );
    rmSync(archivePath, { force: true });
    execFileSync(
      "tar",
      [
        "-czf",
        archivePath,
        "-C",
        stageDir,
        DOGFOOD_DSYM_NAME,
        DOGFOOD_SOURCE_MAP_NAME,
        DOGFOOD_MANIFEST_NAME,
      ],
      { stdio: "inherit" },
    );
    return archivePath;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

export function isManagedDogfoodSymbolsDir(dirPath, expectedShortSha) {
  const manifestPath = path.join(dirPath, DOGFOOD_MANIFEST_NAME);
  if (!existsSync(manifestPath)) {
    return false;
  }
  try {
    const manifest = buildDogfoodManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
    return dogfoodShortSha(manifest.sha) === expectedShortSha.toLowerCase();
  } catch {
    return false;
  }
}

export function planDsymPruning(entries, keep = DOGFOOD_DEFAULT_DSYMS_KEEP) {
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`keep must be a positive integer (got ${JSON.stringify(keep)})`);
  }
  const shaEntries = entries
    .filter((entry) => GIT_SHA_PATTERN.test(entry.name))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return shaEntries.slice(keep).map((entry) => entry.name);
}

function removeManagedDestination(destDir, shortSha) {
  try {
    lstatSync(destDir);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (!isManagedDogfoodSymbolsDir(destDir, shortSha)) {
    throw new Error(
      `Refusing to replace unmanaged path ${destDir}: missing valid ${DOGFOOD_MANIFEST_NAME} matching ${shortSha}`,
    );
  }
  rmSync(destDir, { recursive: true, force: true });
}

export function installMacosDogfoodSymbols(
  archivePath,
  {
    dsymsRoot = path.join(os.homedir(), "Library/Developer/Paseo/dSYMs"),
    keep = DOGFOOD_DEFAULT_DSYMS_KEEP,
    platform = process.platform,
    runMdimport = platform === "darwin"
      ? (dir) => execFileSync("mdimport", [dir], { stdio: "inherit" })
      : null,
  } = {},
) {
  const resolvedArchive = path.resolve(archivePath);
  if (!existsSync(resolvedArchive)) {
    throw new Error(`Dogfood symbols archive not found: ${resolvedArchive}`);
  }
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`keep must be a positive integer (got ${JSON.stringify(keep)})`);
  }
  const resolvedRoot = path.resolve(dsymsRoot);
  mkdirSync(resolvedRoot, { recursive: true });
  // Stage inside the destination root so renameSync stays atomic on the same filesystem.
  const stageDir = mkdtempSync(path.join(resolvedRoot, ".staging-"));
  try {
    execFileSync("tar", ["-xzf", resolvedArchive, "-C", stageDir], { stdio: "inherit" });
    const manifestPath = path.join(stageDir, DOGFOOD_MANIFEST_NAME);
    if (!existsSync(manifestPath)) {
      throw new Error(`Symbols archive missing ${DOGFOOD_MANIFEST_NAME}`);
    }
    const manifest = buildDogfoodManifest(JSON.parse(readFileSync(manifestPath, "utf8")));
    const shortSha = dogfoodShortSha(manifest.sha);
    for (const required of [DOGFOOD_DSYM_NAME, DOGFOOD_SOURCE_MAP_NAME]) {
      const requiredPath = path.join(stageDir, required);
      if (!existsSync(requiredPath)) {
        throw new Error(`Symbols archive missing ${required}`);
      }
    }

    const destDir = path.join(resolvedRoot, shortSha);
    removeManagedDestination(destDir, shortSha);
    renameSync(stageDir, destDir);
    const now = new Date();
    utimesSync(destDir, now, now);

    if (runMdimport) {
      runMdimport(destDir);
    }

    const existing = readdirSync(resolvedRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .filter((entry) =>
        isManagedDogfoodSymbolsDir(path.join(resolvedRoot, entry.name), entry.name),
      )
      .map((entry) => ({
        name: entry.name,
        mtimeMs: statSync(path.join(resolvedRoot, entry.name)).mtimeMs,
      }));
    const pruned = planDsymPruning(existing, keep);
    for (const name of pruned) {
      rmSync(path.join(resolvedRoot, name), { recursive: true, force: true });
    }
    return { destDir, shortSha, manifest, pruned };
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

const GPUI_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function validateGpuiAppVersion(value, label = "GPUI app version") {
  const version = typeof value === "string" ? value.trim() : "";
  if (!GPUI_VERSION_PATTERN.test(version)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
  if (version === "0.0.0") {
    throw new Error(`${label} must not be 0.0.0`);
  }
  return version;
}

export function resolveGpuiAppVersion({ env = process.env, repoRoot = root } = {}) {
  const override = typeof env.PASEO_GPUI_VERSION === "string" ? env.PASEO_GPUI_VERSION.trim() : "";
  const version =
    override || JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).version;
  return validateGpuiAppVersion(version);
}

// The CLI parses `bundle.macos.infoPlist` from desktop.json but does not forward it to the
// packager (@react-native-gpui/cli 0.87.0-alpha.5), and Nightly builds stamp their version via
// PASEO_GPUI_VERSION rather than mutating tracked manifests. Apply both before signing.
export async function applyMacosInfoPlist(
  appPath,
  {
    adhocResign = false,
    entitlementsPath,
    projectRoot = project,
    repoRoot = root,
    env = process.env,
  } = {},
) {
  if (process.platform !== "darwin") {
    throw new Error("gpui apply-macos-info-plist only runs on macOS");
  }
  const resolvedApp = path.resolve(appPath);
  const plistPath = path.join(resolvedApp, "Contents", "Info.plist");
  if (!existsSync(plistPath)) {
    throw new Error(`Missing Info.plist in bundle: ${plistPath}`);
  }
  const { bundle } = await loadGpuiDesktopConfig(projectRoot, "darwin");
  for (const [key, value] of Object.entries(bundle.macos.infoPlist)) {
    if (typeof value !== "string") {
      throw new Error(`desktop.json bundle.macos.infoPlist.${key} must be a string`);
    }
    execFileSync("plutil", ["-replace", key, "-string", value, plistPath], { stdio: "inherit" });
  }
  const appVersion = resolveGpuiAppVersion({ env, repoRoot });
  execFileSync(
    "plutil",
    ["-replace", "CFBundleShortVersionString", "-string", appVersion, plistPath],
    {
      stdio: "inherit",
    },
  );
  if (adhocResign) {
    adhocResignMacosApp(resolvedApp, { entitlementsPath });
  }
}

function parseActoolMajorVersion(output) {
  const versionMatch = output.match(/<key>short-bundle-version<\/key>\s*<string>(\d+)(?:\.\d+)*/u);
  return versionMatch ? Number.parseInt(versionMatch[1], 10) : null;
}

function findXcode26Actool() {
  const candidates = ["actool"];
  if (existsSync("/Applications")) {
    for (const entry of readdirSync("/Applications")) {
      if (!entry.startsWith("Xcode") || !entry.endsWith(".app")) continue;
      const actoolPath = path.join("/Applications", entry, "Contents/Developer/usr/bin/actool");
      if (existsSync(actoolPath) && !candidates.includes(actoolPath)) {
        candidates.push(actoolPath);
      }
    }
  }
  for (const candidate of candidates) {
    const developerDir = candidate.endsWith("/Contents/Developer/usr/bin/actool")
      ? path.resolve(path.dirname(candidate), "../..")
      : null;
    const env = developerDir ? { ...process.env, DEVELOPER_DIR: developerDir } : process.env;
    const result = spawnSync(candidate, ["--version"], { encoding: "utf8", env });
    if (result.status !== 0) continue;
    const major = parseActoolMajorVersion(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    if (major !== null && major >= 26) {
      return { command: candidate, developerDir };
    }
  }
  return null;
}

function runMacosDevTool(tool, args, spawnOptions = { stdio: "inherit" }) {
  for (const candidate of [`/usr/bin/${tool}`, tool]) {
    const check = spawnSync(candidate, ["-h"], { encoding: "utf8" });
    if (!check.error) {
      return execFileSync(candidate, args, spawnOptions);
    }
  }
  return execFileSync("xcrun", [tool, ...args], spawnOptions);
}

function run(command, args, env = {}) {
  const result = spawnSync(command, args, {
    cwd: project,
    stdio: "inherit",
    env: {
      ...buildBaseEnv(),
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

function jsEngineBundle() {
  const appRequire = createRequire(path.join(project, "package.json"));
  return appRequire("@react-native-gpui/core/js-engine.js").activeJsEngineBundle(project);
}

function compiledBundlePath(artifacts) {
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

function compileBundle(artifacts, sourceBundle, extra) {
  const output = compiledBundlePath(artifacts);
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

function runtimeBundlePath(artifacts, sourceBundle) {
  const compiled = compiledBundlePath(artifacts);
  return compiled && existsSync(compiled) ? compiled : sourceBundle;
}

function applyMacosAssetCatalogIcon(appPath, { adhocResign = false, entitlementsPath } = {}) {
  if (process.platform !== "darwin") {
    throw new Error("gpui apply-macos-icon only runs on macOS");
  }
  const resolvedApp = path.resolve(appPath);
  const iconComposerSrc = path.join(desktopAssetsDir, "icon.icon");
  if (!existsSync(iconComposerSrc)) {
    throw new Error(`Missing canonical Icon Composer bundle: ${iconComposerSrc}`);
  }
  const actool = findXcode26Actool();
  if (!actool) {
    process.stdout.write(
      "Xcode 26+ actool unavailable; keeping canonical icon.icns without Assets.car\n",
    );
    return false;
  }

  const workDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-actool-"));
  try {
    const iconCopy = path.join(workDir, "Icon.icon");
    const outDir = path.join(workDir, "out");
    cpSync(iconComposerSrc, iconCopy, { recursive: true });
    mkdirSync(outDir, { recursive: true });

    execFileSync(
      actool.command,
      [
        iconCopy,
        "--compile",
        outDir,
        "--output-format",
        "human-readable-text",
        "--notices",
        "--warnings",
        "--output-partial-info-plist",
        path.join(outDir, "assetcatalog_generated_info.plist"),
        "--app-icon",
        "Icon",
        "--include-all-app-icons",
        "--accent-color",
        "AccentColor",
        "--enable-on-demand-resources",
        "NO",
        "--development-region",
        "en",
        "--target-device",
        "mac",
        "--minimum-deployment-target",
        "26.0",
        "--platform",
        "macosx",
      ],
      {
        stdio: "inherit",
        env: actool.developerDir
          ? { ...process.env, DEVELOPER_DIR: actool.developerDir }
          : process.env,
      },
    );

    const assetsCarSrc = path.join(outDir, "Assets.car");
    if (!existsSync(assetsCarSrc)) {
      throw new Error(`actool did not produce Assets.car in ${outDir}`);
    }
    const contentsDir = path.join(resolvedApp, "Contents");
    const resourcesDir = path.join(contentsDir, "Resources");
    mkdirSync(resourcesDir, { recursive: true });
    cpSync(assetsCarSrc, path.join(resourcesDir, "Assets.car"));

    const plistPath = path.join(contentsDir, "Info.plist");
    execFileSync("plutil", ["-replace", "CFBundleIconName", "-string", "Icon", plistPath], {
      stdio: "inherit",
    });

    if (adhocResign) {
      adhocResignMacosApp(resolvedApp, { entitlementsPath });
    }
    process.stdout.write(`Compiled Liquid Glass Assets.car into ${resolvedApp}\n`);
    return true;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function packageMacosDmg(
  appPath,
  outDir,
  { dogfood = false, baseName = "Paseo-GPUI-experimental-macos-arm64" } = {},
) {
  if (process.platform !== "darwin") {
    throw new Error("gpui package-macos-dmg only runs on macOS");
  }
  const resolvedApp = path.resolve(appPath);
  const resolvedOut = path.resolve(outDir);
  const canonicalIcns = path.join(desktopAssetsDir, "icon.icns");
  if (!existsSync(resolvedApp)) {
    throw new Error(`Packaged .app not found: ${resolvedApp}`);
  }
  if (!existsSync(canonicalIcns)) {
    throw new Error(`Missing canonical macOS .icns: ${canonicalIcns}`);
  }

  const workDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-dmg-"));
  const dmgStage = path.join(workDir, "stage");
  const mountDir = path.join(workDir, "mount");
  const rwDmg = path.join(workDir, "Paseo-GPUI-rw.dmg");
  let mountedDir = null;
  try {
    mkdirSync(dmgStage, { recursive: true });
    mkdirSync(mountDir, { recursive: true });
    mkdirSync(resolvedOut, { recursive: true });

    execFileSync("cp", ["-R", resolvedApp, dmgStage], { stdio: "inherit" });
    execFileSync("ln", ["-s", "/Applications", path.join(dmgStage, "Applications")], {
      stdio: "inherit",
    });

    execFileSync(
      "hdiutil",
      [
        "create",
        "-volname",
        "Paseo GPUI",
        "-srcfolder",
        dmgStage,
        "-ov",
        "-format",
        "UDRW",
        "-fs",
        "HFS+",
        rwDmg,
      ],
      { stdio: "inherit" },
    );

    execFileSync(
      "hdiutil",
      ["attach", rwDmg, "-readwrite", "-noverify", "-noautoopen", "-mountpoint", mountDir],
      { stdio: "inherit" },
    );
    mountedDir = mountDir;

    const volumeIcon = path.join(mountDir, ".VolumeIcon.icns");
    cpSync(canonicalIcns, volumeIcon);
    runMacosDevTool("SetFile", ["-c", "icnC", volumeIcon]);
    runMacosDevTool("SetFile", ["-a", "C", mountDir]);

    execFileSync("hdiutil", ["detach", mountDir], { stdio: "inherit" });
    mountedDir = null;

    const dmgPath = path.join(resolvedOut, `${baseName}.dmg`);
    const zipPath = path.join(resolvedOut, `${baseName}.zip`);
    rmSync(dmgPath, { force: true });
    rmSync(zipPath, { force: true });

    execFileSync(
      "hdiutil",
      ["convert", rwDmg, "-format", "UDZO", "-imagekey", "zlib-level=9", "-o", dmgPath],
      { stdio: "inherit" },
    );

    const verifyMountDir = path.join(workDir, "verify-mount");
    mkdirSync(verifyMountDir, { recursive: true });
    execFileSync(
      "hdiutil",
      ["attach", dmgPath, "-readonly", "-noverify", "-noautoopen", "-mountpoint", verifyMountDir],
      { stdio: "inherit" },
    );
    mountedDir = verifyMountDir;
    const mountedVolumeIcon = path.join(verifyMountDir, ".VolumeIcon.icns");
    if (
      !existsSync(mountedVolumeIcon) ||
      !readFileSync(mountedVolumeIcon).equals(readFileSync(canonicalIcns))
    ) {
      throw new Error(`Mounted DMG .VolumeIcon.icns mismatch in ${dmgPath}`);
    }
    const customIconBit = runMacosDevTool("GetFileInfo", ["-ac", verifyMountDir], {
      encoding: "utf8",
    }).trim();
    if (customIconBit !== "1") {
      throw new Error(
        `Mounted DMG root lacks custom-icon Finder attribute (got ${JSON.stringify(customIconBit)})`,
      );
    }
    execFileSync(
      "node",
      [
        path.join(project, "verify-macos-package.mjs"),
        path.join(verifyMountDir, path.basename(resolvedApp)),
        ...(dogfood ? ["--dogfood"] : []),
      ],
      { stdio: "inherit" },
    );
    execFileSync("hdiutil", ["detach", verifyMountDir], { stdio: "inherit" });
    mountedDir = null;

    execFileSync("ditto", ["-c", "-k", "--keepParent", resolvedApp, zipPath], {
      stdio: "inherit",
    });
  } finally {
    if (mountedDir) {
      try {
        execFileSync("hdiutil", ["detach", mountedDir, "-force"], { stdio: "ignore" });
      } catch {
        // Best-effort cleanup if mount remained attached.
      }
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

function bundleApp(artifacts, sourceBundle, extra) {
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
    "src/app/new.tsx",
    "src/app/h/[serverId]/workspace/[workspaceId]/index.tsx",
  ]) {
    if (!sources.some((source) => source.endsWith(route)))
      throw new Error(`GPUI bundle is missing Paseo route: ${route}`);
  }
  if (isProductionBundle(extra)) {
    verifyAsciiBundle(sourceBundle);
  }
  compileBundle(artifacts, sourceBundle, extra);
}

async function buildOrRunApp(action, artifacts, sourceBundle, extra) {
  ensureV8Binaries();
  run(process.execPath, [fileURLToPath(import.meta.url), "bundle", "--dev", "false"]);
  const appIcon =
    action === "run" ? await resolveConfiguredAppIcon(project, process.platform) : undefined;
  run("cargo", [action, "--manifest-path", "desktop/Cargo.toml", ...extra], {
    RN_GPUI_AUTOLINK_MANIFEST: path.join(project, "desktop/autolink/autolink.json"),
    RN_GPUI_AUTOLINK_CMAKE: path.join(project, "desktop/autolink/autolink.cmake"),
    RN_GPUI_DEV_MODE: "0",
    RN_GPUI_ASSETS_DIR: path.join(artifacts, "assets/assets"),
    RN_GPUI_BUNDLE: runtimeBundlePath(artifacts, sourceBundle),
    ...(appIcon ? { RN_GPUI_APP_ICON: appIcon } : {}),
  });
}

function parseOutDir(extra, defaultDir, commandLabel) {
  let outDir = defaultDir;
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i];
    if (arg === "--out") {
      const value = extra[++i];
      if (!value) throw new Error("--out requires an output directory");
      outDir = path.resolve(value);
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) throw new Error("--out requires an output directory");
      outDir = path.resolve(value);
    } else {
      throw new Error(`Unknown ${commandLabel} argument: ${arg}`);
    }
  }
  return outDir;
}

function parseLinuxOutDir(artifacts, extra) {
  return parseOutDir(extra, path.join(artifacts, "linux/dist"), "gpui:package-linux");
}

function readMachoUuid(targetPath) {
  const output = execFileSync("dwarfdump", ["--uuid", targetPath], { encoding: "utf8" });
  return parseDwarfdumpUuid(output, "arm64");
}

async function packageMacosDogfood(artifacts, extra) {
  if (process.platform !== "darwin") {
    throw new Error("gpui package-macos-dogfood only runs on macOS");
  }
  const outDir = parseOutDir(extra, path.join(artifacts, "macos/dist"), "package-macos-dogfood");
  const targetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(artifacts, "macos/target");
  const dogfoodEnv = buildDogfoodBuildEnv({ env: process.env, targetDir });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();

  ensureV8Binaries();
  run(process.execPath, [fileURLToPath(import.meta.url), "bundle", "--dev", "false"], dogfoodEnv);

  const buildOutDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-dogfood-build-"));
  try {
    run(
      "node",
      [
        "node_modules/react-native/cli.js",
        "package-desktop",
        "--target",
        "app",
        "--out",
        buildOutDir,
      ],
      dogfoodEnv,
    );

    const appPath = path.join(buildOutDir, "Paseo GPUI.app");
    const dsymPath = path.join(buildOutDir, DOGFOOD_DSYM_NAME);
    if (!existsSync(appPath)) {
      throw new Error(`Packaged dogfood .app not found: ${appPath}`);
    }
    if (!existsSync(dsymPath)) {
      throw new Error(`Dogfood dSYM not found next to packaged app: ${dsymPath}`);
    }
    verifyBundleMatchesSourceMap(
      path.join(appPath, "Contents", "Resources", "index.bundle"),
      path.join(artifacts, "paseo.bundle"),
    );

    applyMacosAssetCatalogIcon(appPath, { adhocResign: false });
    await applyMacosInfoPlist(appPath, { adhocResign: false, env: dogfoodEnv });
    adhocResignMacosApp(appPath, { entitlementsPath: DOGFOOD_ENTITLEMENTS_PATH });

    execFileSync("node", [path.join(project, "verify-macos-package.mjs"), appPath, "--dogfood"], {
      stdio: "inherit",
    });

    const baseName = "Paseo-GPUI-dogfood-macos-arm64";
    packageMacosDmg(appPath, outDir, { dogfood: true, baseName });

    const executablePath = path.join(appPath, "Contents", "MacOS", "react-native-gpui-paseo-gpui");
    const dsymUuid = readMachoUuid(dsymPath);
    const binaryUuid = readMachoUuid(executablePath);
    assert.equal(
      dsymUuid,
      binaryUuid,
      `Dogfood dSYM UUID (${dsymUuid}) does not match executable UUID (${binaryUuid})`,
    );

    const manifest = buildDogfoodManifest({
      sha,
      version: resolveGpuiAppVersion({ env: dogfoodEnv }),
      binaryUuid,
    });
    const symbolsArchive = packDogfoodSymbolsArchive({
      dsymPath,
      sourceMapPath: path.join(artifacts, DOGFOOD_SOURCE_MAP_NAME),
      manifest,
      outDir,
    });

    process.stdout.write(
      [
        `Packaged dogfood DMG: ${path.join(outDir, `${baseName}.dmg`)}`,
        `Packaged dogfood ZIP: ${path.join(outDir, `${baseName}.zip`)}`,
        `Packaged dogfood symbols: ${symbolsArchive}`,
        "",
      ].join("\n"),
    );
  } finally {
    rmSync(buildOutDir, { recursive: true, force: true });
  }
}

function parseInstallDogfoodSymbolsArgs(extra) {
  let archivePath = null;
  let dsymsRoot;
  let keep = DOGFOOD_DEFAULT_DSYMS_KEEP;
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i];
    if (arg === "--dest") {
      dsymsRoot = extra[++i];
      if (!dsymsRoot) throw new Error("--dest requires a directory path");
    } else if (arg.startsWith("--dest=")) {
      dsymsRoot = arg.slice("--dest=".length);
      if (!dsymsRoot) throw new Error("--dest requires a directory path");
    } else if (arg === "--keep") {
      keep = Number.parseInt(extra[++i] ?? "", 10);
    } else if (arg.startsWith("--keep=")) {
      keep = Number.parseInt(arg.slice("--keep=".length), 10);
    } else if (!arg.startsWith("-") && archivePath === null) {
      archivePath = arg;
    } else {
      throw new Error(`Unknown install-macos-dogfood-symbols argument: ${arg}`);
    }
  }
  if (!archivePath) {
    throw new Error("install-macos-dogfood-symbols requires a symbols tarball path");
  }
  return { archivePath, ...(dsymsRoot ? { dsymsRoot } : {}), keep };
}

function verifyExtractedLinuxArchive(archivePath, verifyRoot, packageName, binaryName) {
  execFileSync("tar", ["-xzf", archivePath, "-C", verifyRoot], { stdio: "inherit" });
  const extracted = path.join(verifyRoot, packageName);
  const extractedBinary = path.join(extracted, "bin", binaryName);
  for (const required of [
    path.join(extracted, "paseo-gpui"),
    path.join(extracted, "bin/paseo-gpui"),
    extractedBinary,
    path.join(extracted, "lib/libv8.so"),
    path.join(extracted, "lib", binaryName, "index.bundle"),
  ]) {
    if (!existsSync(required)) {
      throw new Error(`Extracted Linux package missing required file: ${required}`);
    }
  }
  verifyAsciiBundle(path.join(extracted, "lib", binaryName, "index.bundle"));
  verifyLinuxDesktopAssets(extracted, binaryName);

  // Verify symlinked PATH invocation (e.g. ~/.local/bin/paseo-gpui -> <extracted>/paseo-gpui).
  const symlinkBinDir = path.join(verifyRoot, "path-bin");
  mkdirSync(symlinkBinDir, { recursive: true });
  const symlinkLauncher = path.join(symlinkBinDir, "paseo-gpui");
  symlinkSync(path.join(extracted, "paseo-gpui"), symlinkLauncher);
  const resolvedLauncher = execFileSync("readlink", ["-f", "--", symlinkLauncher], {
    encoding: "utf8",
  }).trim();
  if (
    realpathSync(path.join(path.dirname(resolvedLauncher), binaryName)) !==
    realpathSync(extractedBinary)
  ) {
    throw new Error(
      `Symlinked launcher ${symlinkLauncher} resolved to ${resolvedLauncher}, missing ${binaryName}`,
    );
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
}

async function packageLinux(artifacts, sourceBundle, extra) {
  if (process.platform !== "linux") {
    throw new Error("gpui:package-linux only runs on Linux");
  }
  const outDir = parseLinuxOutDir(artifacts, extra);
  ensureV8Binaries();
  run(process.execPath, [fileURLToPath(import.meta.url), "bundle", "--dev", "false"]);
  run("cargo", ["build", "--manifest-path", "desktop/Cargo.toml", "--release"], {
    RN_GPUI_AUTOLINK_MANIFEST: path.join(project, "desktop/autolink/autolink.json"),
    RN_GPUI_AUTOLINK_CMAKE: path.join(project, "desktop/autolink/autolink.cmake"),
    RN_GPUI_DEV_MODE: "0",
    RN_GPUI_PACKAGING: "1",
    RN_GPUI_ASSETS_DIR: path.join(artifacts, "assets/assets"),
    RN_GPUI_BUNDLE: runtimeBundlePath(artifacts, sourceBundle),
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
  const archiveName = `paseo-gpui-experimental-linux-${archLabel}.tar.gz`;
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

    cpSync(runtimeBundlePath(artifacts, sourceBundle), path.join(resourceDir, "index.bundle"));
    const assetsSource = path.join(artifacts, "assets/assets");
    if (existsSync(assetsSource)) {
      cpSync(assetsSource, path.join(resourceDir, "assets"), { recursive: true });
    }

    stageLinuxDesktopAssets(pkgDir, resourceDir);

    writeFileSync(path.join(binDir, "paseo-gpui"), renderLinuxLauncher(binaryName), {
      mode: 0o755,
    });
    symlinkSync("bin/paseo-gpui", path.join(pkgDir, "paseo-gpui"));

    mkdirSync(outDir, { recursive: true });
    const archivePath = path.join(outDir, archiveName);
    rmSync(archivePath, { force: true });
    execFileSync("tar", ["-czf", archivePath, "-C", stageRoot, packageName], {
      stdio: "inherit",
    });

    verifyExtractedLinuxArchive(archivePath, verifyRoot, packageName, binaryName);
    process.stdout.write(`Packaged and verified Linux archive: ${archivePath}\n`);
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
    rmSync(verifyRoot, { recursive: true, force: true });
  }
}

async function main() {
  const action = process.argv[2] ?? "run";
  const extra = process.argv.slice(3);
  const artifacts = path.join(root, ".artifacts/gpui");
  const sourceBundle = path.join(artifacts, "paseo.bundle");
  process.env.RN_GPUI_JS_ENGINE ??= "v8";
  mkdirSync(artifacts, { recursive: true });

  if (action === "install") {
    const localRepo = parseLocalInstallArg(extra);
    run("npm", ["ci", "--workspaces=false"]);
    if (localRepo) installLocalRuntime(localRepo);
    ensureV8Binaries();
  } else if (action === "bundle") {
    bundleApp(artifacts, sourceBundle, extra);
  } else if (action === "build" || action === "run") {
    await buildOrRunApp(action, artifacts, sourceBundle, extra);
  } else if (action === "package-linux") {
    await packageLinux(artifacts, sourceBundle, extra);
  } else if (action === "apply-macos-icon") {
    const adhocResign = extra.includes("--adhoc-resign");
    const appPath = extra.find((arg) => !arg.startsWith("-"));
    if (!appPath) throw new Error("apply-macos-icon requires an .app bundle path");
    applyMacosAssetCatalogIcon(appPath, { adhocResign });
  } else if (action === "apply-macos-info-plist") {
    const adhocResign = extra.includes("--adhoc-resign");
    const appPath = extra.find((arg) => !arg.startsWith("-"));
    if (!appPath) throw new Error("apply-macos-info-plist requires an .app bundle path");
    await applyMacosInfoPlist(appPath, { adhocResign });
  } else if (action === "package-macos-dmg") {
    const [appPath, outDir] = extra;
    if (!appPath || !outDir) {
      throw new Error("package-macos-dmg requires <appPath> and <outDir>");
    }
    packageMacosDmg(appPath, outDir);
  } else if (action === "package-macos-dogfood") {
    await packageMacosDogfood(artifacts, extra);
  } else if (action === "install-macos-dogfood-symbols") {
    const options = parseInstallDogfoodSymbolsArgs(extra);
    const result = installMacosDogfoodSymbols(options.archivePath, {
      ...(options.dsymsRoot ? { dsymsRoot: options.dsymsRoot } : {}),
      keep: options.keep,
    });
    process.stdout.write(
      `Installed dogfood symbols (${result.shortSha}) to ${result.destDir}` +
        (result.pruned.length > 0 ? `; pruned ${result.pruned.join(", ")}` : "") +
        "\n",
    );
  } else {
    throw new Error(`Unknown GPUI action: ${action}`);
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
