import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  resolveConfiguredAppIcon,
  stageLinuxDesktopAssets,
  verifyLinuxDesktopAssets,
} from "../../../scripts/gpui.mjs";
import {
  DEFAULT_CANONICAL_ICNS_PATH,
  DEFAULT_CLI_ICON_PNG_PATH,
  verifyMacosAppIcon,
} from "./verify-macos-package.mjs";

const gpuiDir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = path.resolve(gpuiDir, "../../..");

function buildIcnsWithChunk(type, payload) {
  const chunk = Buffer.alloc(8 + payload.length);
  chunk.write(type, 0, "latin1");
  chunk.writeUInt32BE(chunk.length, 4);
  payload.copy(chunk, 8);

  const header = Buffer.alloc(8);
  header.write("icns", 0, "latin1");
  header.writeUInt32BE(8 + chunk.length, 4);
  return Buffer.concat([header, chunk]);
}

function createFakeMacosApp(
  parentDir,
  {
    bundleName = "Paseo GPUI.app",
    iconFileName = "icon@2x.icns",
    plistIconFile = iconFileName,
    icnsBytes = readFileSync(DEFAULT_CANONICAL_ICNS_PATH),
    iconName = null,
    assetsCarBytes = null,
  } = {},
) {
  const appPath = path.join(parentDir, bundleName);
  const contentsDir = path.join(appPath, "Contents");
  const resourcesDir = path.join(contentsDir, "Resources");
  mkdirSync(resourcesDir, { recursive: true });

  const plistEntries = [
    "  <key>CFBundleExecutable</key>",
    "  <string>react-native-gpui-paseo-gpui</string>",
    "  <key>CFBundleIdentifier</key>",
    "  <string>sh.paseo.gpui</string>",
    "  <key>LSMinimumSystemVersion</key>",
    "  <string>15.0</string>",
  ];
  if (plistIconFile !== null) {
    plistEntries.push(`  <key>CFBundleIconFile</key>`, `  <string>${plistIconFile}</string>`);
  }
  if (iconName !== null) {
    plistEntries.push(`  <key>CFBundleIconName</key>`, `  <string>${iconName}</string>`);
  }
  writeFileSync(
    path.join(contentsDir, "Info.plist"),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      ...plistEntries,
      "</dict>",
      "</plist>",
      "",
    ].join("\n"),
  );

  if (iconFileName !== null && icnsBytes !== null) {
    writeFileSync(path.join(resourcesDir, iconFileName), icnsBytes);
  }
  if (assetsCarBytes !== null) {
    writeFileSync(path.join(resourcesDir, "Assets.car"), assetsCarBytes);
  }
  return appPath;
}

test("GPUI desktop config resolves canonical Paseo icons on macOS and Linux", async () => {
  assert.equal(
    resolveConfiguredAppIcon(gpuiDir, "darwin", repoRoot),
    path.join(repoRoot, "packages/desktop/assets/icon.icns"),
  );
  assert.equal(
    resolveConfiguredAppIcon(gpuiDir, "linux", repoRoot),
    path.join(repoRoot, "packages/desktop/assets/icon.png"),
  );

  const cliConfigModule = path.join(
    gpuiDir,
    "node_modules/@react-native-gpui/cli/src/desktop-config.js",
  );
  if (existsSync(cliConfigModule)) {
    const { loadDesktopConfig } = await import(pathToFileURL(cliConfigModule).href);
    const macConfig = loadDesktopConfig(gpuiDir, "darwin");
    const linuxConfig = loadDesktopConfig(gpuiDir, "linux");
    assert.equal(
      path.resolve(gpuiDir, "desktop", macConfig.icon),
      path.join(repoRoot, "packages/desktop/assets/icon.icns"),
    );
    assert.equal(
      path.resolve(gpuiDir, "desktop", linuxConfig.icon),
      path.join(repoRoot, "packages/desktop/assets/icon.png"),
    );
  }
});

test("verifyMacosAppIcon accepts canonical Paseo .icns (with and without Assets.car)", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-mac-icon-ok-"));
  try {
    const legacyApp = createFakeMacosApp(tempDir, { bundleName: "Legacy.app" });
    const legacyResult = verifyMacosAppIcon(legacyApp);
    assert.equal(legacyResult.hasAssetsCar, false);

    const stemOnlyApp = createFakeMacosApp(tempDir, {
      bundleName: "StemOnly.app",
      iconFileName: "icon@2x.icns",
      plistIconFile: "icon@2x",
    });
    verifyMacosAppIcon(stemOnlyApp);

    const glassApp = createFakeMacosApp(tempDir, {
      bundleName: "Glass.app",
      iconName: "Icon",
      assetsCarBytes: Buffer.from("BOMStore-mock-car"),
    });
    const glassResult = verifyMacosAppIcon(glassApp, { requireAssetCatalog: true });
    assert.equal(glassResult.hasAssetsCar, true);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("verifyMacosAppIcon rejects missing icons, mismatched icons, and default-icon fallback", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-mac-icon-bad-"));
  try {
    const missingKeyApp = createFakeMacosApp(tempDir, {
      bundleName: "MissingKey.app",
      plistIconFile: null,
    });
    assert.throws(() => verifyMacosAppIcon(missingKeyApp), /CFBundleIconFile/);

    const missingFileApp = createFakeMacosApp(tempDir, {
      bundleName: "MissingFile.app",
      icnsBytes: null,
    });
    assert.throws(() => verifyMacosAppIcon(missingFileApp), /missing CFBundleIconFile/);

    const defaultIconFixture = existsSync(DEFAULT_CLI_ICON_PNG_PATH)
      ? DEFAULT_CLI_ICON_PNG_PATH
      : path.join(tempDir, "fallback-default-icon.png");
    if (!existsSync(defaultIconFixture)) {
      writeFileSync(defaultIconFixture, Buffer.from("synthetic-default-icon-png"));
    }
    const defaultIcns = buildIcnsWithChunk("ic10", readFileSync(defaultIconFixture));
    const fallbackApp = createFakeMacosApp(tempDir, {
      bundleName: "Fallback.app",
      icnsBytes: defaultIcns,
    });
    assert.throws(
      () => verifyMacosAppIcon(fallbackApp, { defaultIconPngPath: defaultIconFixture }),
      /default-icon\.png/,
    );

    const wrongIcnsApp = createFakeMacosApp(tempDir, {
      bundleName: "WrongIcon.app",
      icnsBytes: buildIcnsWithChunk("ic10", Buffer.from("not-paseo-icon")),
    });
    assert.throws(() => verifyMacosAppIcon(wrongIcnsApp), /does not match canonical/);

    const danglingCatalogNameApp = createFakeMacosApp(tempDir, {
      bundleName: "DanglingName.app",
      iconName: "Icon",
    });
    assert.throws(() => verifyMacosAppIcon(danglingCatalogNameApp), /Assets\.car is missing/);

    const missingCatalogNameApp = createFakeMacosApp(tempDir, {
      bundleName: "MissingName.app",
      assetsCarBytes: Buffer.from("CAR"),
    });
    assert.throws(() => verifyMacosAppIcon(missingCatalogNameApp), /missing CFBundleIconName/);

    const noCatalogApp = createFakeMacosApp(tempDir, { bundleName: "NoCatalog.app" });
    assert.throws(
      () => verifyMacosAppIcon(noCatalogApp, { requireAssetCatalog: true }),
      /Asset Catalog/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("stageLinuxDesktopAssets and verifyLinuxDesktopAssets enforce Linux icon and desktop parity", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-linux-icon-"));
  try {
    const pkgDir = path.join(tempDir, "paseo-gpui-linux-x64");
    const binaryName = "react-native-gpui-paseo-gpui";
    const resourceDir = path.join(pkgDir, "lib", binaryName);
    mkdirSync(resourceDir, { recursive: true });

    stageLinuxDesktopAssets(pkgDir, resourceDir, repoRoot);
    verifyLinuxDesktopAssets(pkgDir, binaryName, repoRoot);

    writeFileSync(
      path.join(pkgDir, "share/icons/hicolor/512x512/apps/sh.paseo.gpui.png"),
      Buffer.from("corrupted"),
    );
    assert.throws(() => verifyLinuxDesktopAssets(pkgDir, binaryName, repoRoot), /does not match/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
