import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const gpuiDir = fileURLToPath(new URL(".", import.meta.url));
export const DEFAULT_CANONICAL_ICNS_PATH = path.resolve(gpuiDir, "../../desktop/assets/icon.icns");
export const DEFAULT_CLI_ICON_PNG_PATH = path.join(
  gpuiDir,
  "node_modules/@react-native-gpui/cli/assets/default-icon.png",
);

function decodeXmlEntities(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");
}

function parseXmlPlist(xmlText) {
  const result = {};
  const dictMatch = xmlText.match(/<dict>([\s\S]*)<\/dict>/);
  if (!dictMatch) {
    throw new Error("Invalid XML Info.plist: missing top-level <dict>");
  }
  const entryPattern =
    /<key>([^<]+)<\/key>\s*(?:<string>([^<]*)<\/string>|<(true|false)\/>|<integer>([^<]+)<\/integer>|<real>([^<]+)<\/real>)/g;
  for (const match of dictMatch[1].matchAll(entryPattern)) {
    const key = decodeXmlEntities(match[1]);
    if (match[2] !== undefined) {
      result[key] = decodeXmlEntities(match[2]);
    } else if (match[3] !== undefined) {
      result[key] = match[3] === "true";
    } else if (match[4] !== undefined) {
      result[key] = Number.parseInt(match[4], 10);
    } else if (match[5] !== undefined) {
      result[key] = Number.parseFloat(match[5]);
    }
  }
  return result;
}

export function readBundleInfoPlist(appPath) {
  const plistPath = path.join(appPath, "Contents", "Info.plist");
  assert.ok(existsSync(plistPath), `Missing Info.plist in bundle: ${plistPath}`);
  if (process.platform === "darwin") {
    return JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath]));
  }
  return parseXmlPlist(readFileSync(plistPath, "utf8"));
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
  const chunks = parseIcnsChunks(actualIcns);
  if (defaultIconPngPath && existsSync(defaultIconPngPath)) {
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
  const hasIconName =
    typeof info.CFBundleIconName === "string" && info.CFBundleIconName.trim().length > 0;
  if (hasIconName) {
    assert.ok(
      hasAssetsCar,
      `Info.plist sets CFBundleIconName=${info.CFBundleIconName} but ${assetsCarPath} is missing`,
    );
  }
  if (hasAssetsCar) {
    assert.ok(hasIconName, `${assetsCarPath} exists but Info.plist is missing CFBundleIconName`);
    assert.ok(statSync(assetsCarPath).size > 0, `${assetsCarPath} must not be empty`);
  }
  if (requireAssetCatalog) {
    assert.ok(
      hasAssetsCar && hasIconName,
      `Expected compiled Asset Catalog icon (Assets.car + CFBundleIconName) in ${appPath}`,
    );
  }
  return { bundledIconPath, hasAssetsCar };
}

function version(value) {
  const parts = value.split(".").map(Number);
  return (parts[0] * 256 + (parts[1] ?? 0)) * 256 + (parts[2] ?? 0);
}

export function verifyMacosPackage(appPath, options = {}) {
  assert.equal(process.platform, "darwin", "Run package verification on macOS");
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

  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  const signature = spawnSync("codesign", ["-dvvv", executable], { encoding: "utf8" });
  assert.equal(signature.status, 0, signature.stderr);
  if (
    signature.stderr.includes("Signature=adhoc") &&
    /flags=[^\n]*\bruntime\b/.test(signature.stderr) &&
    libraries.length > 0
  ) {
    const entitlements = execFileSync("codesign", [
      "-d",
      "--entitlements",
      "-",
      "--xml",
      executable,
    ]);
    assert.ok(entitlements.length > 0, "Ad-hoc app has no library-validation entitlement");
    const values = JSON.parse(
      execFileSync("plutil", ["-convert", "json", "-o", "-", "--", "-"], {
        input: entitlements,
      }),
    );
    assert.equal(
      values["com.apple.security.cs.disable-library-validation"],
      true,
      "Ad-hoc app cannot satisfy Team ID library validation on a Mac with SIP enabled",
    );
  }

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

  console.log(
    `PASS: bundle icon, signatures, ad-hoc library loading policy, and macOS deployment targets: ${app}`,
  );
}

const isCli =
  Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isCli) {
  const args = process.argv.slice(2);
  const requireAssetCatalog = args.includes("--require-asset-catalog");
  const target = args.find((arg) => !arg.startsWith("-"));
  assert.ok(target, "Pass the packaged .app path");
  verifyMacosPackage(target, { requireAssetCatalog });
}
