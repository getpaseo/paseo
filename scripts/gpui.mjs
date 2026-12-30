import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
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

function adhocResignMacosApp(resolvedApp) {
  execFileSync(
    "codesign",
    [
      "--force",
      "--sign",
      "-",
      "--options",
      "runtime",
      "--entitlements",
      path.join(project, "desktop/entitlements.mac.adhoc.plist"),
      resolvedApp,
    ],
    { stdio: "inherit" },
  );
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
  { adhocResign = false, projectRoot = project, repoRoot = root, env = process.env } = {},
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
    adhocResignMacosApp(resolvedApp);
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

function applyMacosAssetCatalogIcon(appPath, { adhocResign = false } = {}) {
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
      adhocResignMacosApp(resolvedApp);
    }
    process.stdout.write(`Compiled Liquid Glass Assets.car into ${resolvedApp}\n`);
    return true;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function packageMacosDmg(appPath, outDir) {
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

    const dmgPath = path.join(resolvedOut, "Paseo-GPUI-experimental-macos-arm64.dmg");
    const zipPath = path.join(resolvedOut, "Paseo-GPUI-experimental-macos-arm64.zip");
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

function parseLinuxOutDir(artifacts, extra) {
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
  return outDir;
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
  } else {
    throw new Error(`Unknown GPUI action: ${action}`);
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
