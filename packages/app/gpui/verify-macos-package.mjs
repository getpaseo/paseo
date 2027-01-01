import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readConfiguredUrlSchemes,
  validateGpuiAppVersion,
  verifyAsciiBundle,
} from "../../../scripts/gpui.mjs";

const gpuiDir = fileURLToPath(new URL(".", import.meta.url));
export const DEFAULT_CANONICAL_ICNS_PATH = path.resolve(gpuiDir, "../../desktop/assets/icon.icns");
export const DEFAULT_CLI_ICON_PNG_PATH = path.join(
  gpuiDir,
  "node_modules/@react-native-gpui/cli/assets/default-icon.png",
);

export function readBundleInfoPlist(appPath) {
  const plistPath = path.join(appPath, "Contents", "Info.plist");
  assert.ok(existsSync(plistPath), `Missing Info.plist in bundle: ${plistPath}`);
  return JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath]));
}

export function readAssetCatalogEntries(assetsCarPath) {
  const output = execFileSync("assetutil", ["--info", assetsCarPath], { encoding: "utf8" });
  const parsed = JSON.parse(output);
  return Array.isArray(parsed) ? parsed : [];
}

export function parseIcnsChunks(buffer) {
  assert.ok(buffer.length >= 8, "Invalid .icns file: shorter than 8-byte header");
  assert.equal(
    buffer.subarray(0, 4).toString("latin1"),
    "icns",
    "Invalid .icns file: missing icns magic header",
  );
  const declaredLength = buffer.readUInt32BE(4);
  assert.equal(
    declaredLength,
    buffer.length,
    `Invalid .icns file: header declares ${declaredLength} bytes, got ${buffer.length}`,
  );
  const chunks = [];
  let offset = 8;
  while (offset < buffer.length) {
    assert.ok(offset + 8 <= buffer.length, `Truncated .icns chunk header at offset ${offset}`);
    const type = buffer.subarray(offset, offset + 4).toString("latin1");
    const length = buffer.readUInt32BE(offset + 4);
    assert.ok(
      length >= 8 && offset + length <= buffer.length,
      `Invalid .icns chunk length for ${type}`,
    );
    chunks.push({ type, data: buffer.subarray(offset + 8, offset + length) });
    offset += length;
  }
  return chunks;
}

function resolveBundleIcnsPath(resourcesDir, iconFileName) {
  const direct = path.join(resourcesDir, iconFileName);
  if (existsSync(direct)) return direct;
  if (!iconFileName.endsWith(".icns")) {
    const withExtension = path.join(resourcesDir, `${iconFileName}.icns`);
    if (existsSync(withExtension)) return withExtension;
  }
  return null;
}

export function verifyMacosAppIcon(
  appPath,
  {
    info = readBundleInfoPlist(appPath),
    canonicalIcnsPath = DEFAULT_CANONICAL_ICNS_PATH,
    defaultIconPngPath = DEFAULT_CLI_ICON_PNG_PATH,
    requireAssetCatalog = false,
    inspectAssetCatalog = readAssetCatalogEntries,
  } = {},
) {
  const resourcesDir = path.join(appPath, "Contents", "Resources");
  assert.ok(
    typeof info.CFBundleIconFile === "string" && info.CFBundleIconFile.trim().length > 0,
    "Info.plist must declare a non-empty CFBundleIconFile",
  );
  const bundledIconPath = resolveBundleIcnsPath(resourcesDir, info.CFBundleIconFile.trim());
  assert.ok(
    bundledIconPath,
    `Packaged macOS app is missing CFBundleIconFile (${info.CFBundleIconFile}) in ${resourcesDir}`,
  );

  const actualIcns = readFileSync(bundledIconPath);
  if (existsSync(defaultIconPngPath)) {
    const chunks = parseIcnsChunks(actualIcns);
    const defaultIconPng = readFileSync(defaultIconPngPath);
    assert.ok(
      !chunks.some((chunk) => chunk.data.equals(defaultIconPng)),
      `Packaged macOS app icon fell back to @react-native-gpui/cli default-icon.png (${bundledIconPath})`,
    );
  }

  assert.ok(existsSync(canonicalIcnsPath), `Missing canonical Paseo .icns: ${canonicalIcnsPath}`);
  const canonicalIcns = readFileSync(canonicalIcnsPath);
  assert.ok(
    actualIcns.equals(canonicalIcns),
    `Packaged macOS app icon (${bundledIconPath}) does not match canonical ${canonicalIcnsPath}`,
  );

  const assetsCarPath = path.join(resourcesDir, "Assets.car");
  const hasAssetsCar = existsSync(assetsCarPath);
  const iconName = typeof info.CFBundleIconName === "string" ? info.CFBundleIconName.trim() : "";
  const hasIconName = iconName.length > 0;
  if (hasIconName) {
    assert.ok(
      hasAssetsCar,
      `Info.plist sets CFBundleIconName=${iconName} but ${assetsCarPath} is missing`,
    );
  }
  if (hasAssetsCar) {
    assert.ok(hasIconName, `${assetsCarPath} exists but Info.plist is missing CFBundleIconName`);
    assert.ok(statSync(assetsCarPath).size > 0, `${assetsCarPath} must not be empty`);
    const catalogEntries = inspectAssetCatalog(assetsCarPath);
    assert.ok(
      catalogEntries.some((entry) => entry && typeof entry === "object" && entry.Name === iconName),
      `Compiled ${assetsCarPath} does not contain CFBundleIconName "${iconName}"`,
    );
  }
  if (requireAssetCatalog) {
    assert.ok(
      hasAssetsCar && hasIconName,
      `Expected compiled Asset Catalog icon (Assets.car + CFBundleIconName) in ${appPath}`,
    );
  }
  return { bundledIconPath, hasAssetsCar };
}

function readExecutableEntitlements(executable) {
  const xml = execFileSync("codesign", ["-d", "--entitlements", "-", "--xml", executable]);
  if (xml.length === 0) return {};
  return JSON.parse(
    execFileSync("plutil", ["-convert", "json", "-o", "-", "--", "-"], { input: xml }),
  );
}

export function verifyMacosUrlSchemes(info, expectedSchemes = readConfiguredUrlSchemes()) {
  assert.ok(
    Array.isArray(info.CFBundleURLTypes) && info.CFBundleURLTypes.length > 0,
    "Info.plist must declare CFBundleURLTypes for deep-link handling",
  );
  const registeredSchemes = info.CFBundleURLTypes.flatMap((entry) =>
    entry && typeof entry === "object" && Array.isArray(entry.CFBundleURLSchemes)
      ? entry.CFBundleURLSchemes.filter((scheme) => typeof scheme === "string")
      : [],
  );
  for (const scheme of expectedSchemes) {
    assert.ok(
      registeredSchemes.includes(scheme),
      `Info.plist CFBundleURLTypes must register scheme "${scheme}" (found: ${JSON.stringify(registeredSchemes)})`,
    );
  }
}

export function verifyMacosAppVersion(info) {
  validateGpuiAppVersion(info.CFBundleShortVersionString, "Info.plist CFBundleShortVersionString");
}

/**
 * Dictation records from the microphone. Without the usage string the system refuses the
 * microphone without asking, and a hardened-runtime app also needs the audio-input entitlement.
 */
export function verifyMacosMicrophoneAccess(info, entitlements) {
  assert.ok(
    typeof info.NSMicrophoneUsageDescription === "string" &&
      info.NSMicrophoneUsageDescription.trim().length > 0,
    "Info.plist must declare a non-empty NSMicrophoneUsageDescription",
  );
  assert.equal(
    entitlements["com.apple.security.device.audio-input"],
    true,
    "The app must be signed with the com.apple.security.device.audio-input entitlement",
  );
}

/**
 * Public / Developer ID signed binaries must never carry `get-task-allow` (Apple notarization
 * rejects it). Dogfood ad-hoc builds require `get-task-allow = true` so `sample` and `lldb` can
 * attach under Hardened Runtime.
 */
export function verifyMacosDebuggingEntitlements({
  signatureStderr,
  entitlements,
  dogfood = false,
  binaryName = "app executable",
}) {
  const isAdhoc = signatureStderr.includes("Signature=adhoc");
  const hasGetTaskAllow = Object.hasOwn(entitlements, "com.apple.security.get-task-allow");
  if (!isAdhoc && hasGetTaskAllow) {
    assert.fail(
      `Non-adhoc (Developer ID) binary ${binaryName} must not contain the com.apple.security.get-task-allow entitlement`,
    );
  }
  if (dogfood) {
    assert.equal(
      entitlements["com.apple.security.get-task-allow"],
      true,
      `Dogfood ${binaryName} must be signed with com.apple.security.get-task-allow = true (use entitlements.mac.dogfood.plist)`,
    );
  }
}

function defaultReadSymbols(executable) {
  return execFileSync("nm", ["-p", executable], {
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
}

// `strip -x` removes local (`t`) symbols while preserving external (`T`) ones.
const DEFINED_RUST_SYMBOL_PATTERN = /^[0-9a-fA-F]+\s+t\s+.*react_native_gpui/m;

/**
 * Dogfood builds must retain local Rust symbols (`RN_GPUI_KEEP_SYMBOLS=1`, skipping `strip -x`)
 * so `sample`, Activity Monitor spindumps, and `lldb` resolve function names out of the box.
 */
export function verifyMacosUnstrippedSymbols(
  executable,
  { readSymbols = defaultReadSymbols } = {},
) {
  const output = readSymbols(executable);
  assert.match(
    output,
    DEFINED_RUST_SYMBOL_PATTERN,
    `Dogfood binary ${path.basename(executable)} appears stripped: no defined react_native_gpui text symbols found`,
  );
}

function version(value) {
  const parts = value.split(".").map(Number);
  return (parts[0] * 256 + (parts[1] ?? 0)) * 256 + (parts[2] ?? 0);
}

export function verifyMacosPackage(appPath, options = {}) {
  assert.equal(process.platform, "darwin", "Run package verification on macOS");
  const { dogfood = false } = options;
  const app = path.resolve(appPath);
  const contents = path.join(app, "Contents");
  const info = readBundleInfoPlist(app);
  const executable = path.join(contents, "MacOS", info.CFBundleExecutable);
  const frameworks = path.join(contents, "Frameworks");
  const libraries = existsSync(frameworks)
    ? readdirSync(frameworks, { recursive: true })
        .filter((name) => name.endsWith(".dylib"))
        .map((name) => path.join(frameworks, name))
    : [];

  verifyMacosAppIcon(app, { info, ...options });
  verifyMacosUrlSchemes(info);
  verifyMacosAppVersion(info);
  verifyAsciiBundle(path.join(contents, "Resources", "index.bundle"));

  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  const signature = spawnSync("codesign", ["-dvvv", executable], { encoding: "utf8" });
  assert.equal(signature.status, 0, signature.stderr);
  const entitlements = readExecutableEntitlements(executable);
  if (
    signature.stderr.includes("Signature=adhoc") &&
    /flags=[^\n]*\bruntime\b/.test(signature.stderr) &&
    libraries.length > 0
  ) {
    assert.equal(
      entitlements["com.apple.security.cs.disable-library-validation"],
      true,
      "Ad-hoc app cannot satisfy Team ID library validation on a Mac with SIP enabled",
    );
  }

  verifyMacosDebuggingEntitlements({
    signatureStderr: signature.stderr,
    entitlements,
    dogfood,
    binaryName: path.basename(executable),
  });
  for (const library of libraries) {
    const librarySignature = spawnSync("codesign", ["-dvvv", library], { encoding: "utf8" });
    assert.equal(librarySignature.status, 0, librarySignature.stderr);
    verifyMacosDebuggingEntitlements({
      signatureStderr: librarySignature.stderr,
      entitlements: readExecutableEntitlements(library),
      dogfood: false,
      binaryName: path.basename(library),
    });
  }

  if (dogfood) {
    verifyMacosUnstrippedSymbols(executable);
  }

  verifyMacosMicrophoneAccess(info, entitlements);

  assert.ok(info.LSMinimumSystemVersion, "The app must declare its minimum macOS version");
  for (const binary of [executable, ...libraries]) {
    const build = execFileSync("xcrun", ["vtool", "-show-build", binary], { encoding: "utf8" });
    const minima = [...build.matchAll(/\bminos\s+(\d+(?:\.\d+)*)/g)].map((match) => match[1]);
    assert.ok(minima.length > 0, `No macOS deployment target found in ${binary}`);
    for (const minimum of minima) {
      assert.ok(
        version(minimum) <= version(info.LSMinimumSystemVersion),
        `${path.basename(binary)} requires macOS ${minimum}, above the app's ${info.LSMinimumSystemVersion}`,
      );
    }
  }

  const modeSummary = dogfood ? "dogfood symbols + get-task-allow, " : "";
  console.log(
    `PASS: bundle icon, URL schemes, app version, pure-ASCII JS bundle, signatures, ${modeSummary}ad-hoc library loading policy, microphone access, and macOS deployment targets: ${app}`,
  );
}

const isCli =
  Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isCli) {
  const args = process.argv.slice(2);
  const requireAssetCatalog = args.includes("--require-asset-catalog");
  const dogfood = args.includes("--dogfood");
  const target = args.find((arg) => !arg.startsWith("-"));
  assert.ok(target, "Pass the packaged .app path");
  verifyMacosPackage(target, { requireAssetCatalog, dogfood });
}
