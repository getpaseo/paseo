import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  applyMacosInfoPlist,
  renderLinuxDesktopEntry,
  renderLinuxLauncher,
  resolveConfiguredAppIcon,
  resolveGpuiAppVersion,
  stageLinuxDesktopAssets,
  verifyAsciiBundle,
  verifyLinuxDesktopAssets,
} from "../../../scripts/gpui.mjs";
import {
  DEFAULT_CANONICAL_ICNS_PATH,
  DEFAULT_CLI_ICON_PNG_PATH,
  readBundleInfoPlist,
  verifyMacosAppIcon,
  verifyMacosAppVersion,
  verifyMacosDebuggingEntitlements,
  verifyMacosMicrophoneAccess,
  verifyMacosUnstrippedSymbols,
  verifyMacosUrlSchemes,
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

  const info = {
    CFBundleExecutable: "react-native-gpui-paseo-gpui",
    CFBundleIdentifier: "sh.paseo.gpui",
    LSMinimumSystemVersion: "15.0",
    ...(plistIconFile !== null ? { CFBundleIconFile: plistIconFile } : {}),
    ...(iconName !== null ? { CFBundleIconName: iconName } : {}),
  };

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
  return { appPath, info };
}

// The CLI's own loader, so these tests read desktop.json the way packaging does.
// Entitlement plists here are flat `<key>` / `<true/>` pairs; comments do not grant anything.
function parseBooleanEntitlements(xml) {
  const entitlements = {};
  const uncommented = xml.replace(/<!--[\s\S]*?-->/g, "");
  for (const [, key, value] of uncommented.matchAll(/<key>([^<]+)<\/key>\s*<(true|false)\s*\/>/g)) {
    entitlements[key] = value === "true";
  }
  return entitlements;
}

async function loadGpuiDesktopConfig(platform) {
  const cliConfigModule = path.join(
    gpuiDir,
    "node_modules/@react-native-gpui/cli/src/desktop-config.js",
  );
  assert.ok(
    existsSync(cliConfigModule),
    `Missing ${cliConfigModule}; run npm run gpui:install before running GPUI packaging tests`,
  );
  const { loadDesktopConfig } = await import(pathToFileURL(cliConfigModule).href);
  return loadDesktopConfig(gpuiDir, platform);
}

test("GPUI desktop config resolves canonical Paseo icons on macOS and Linux via CLI loader", async () => {
  const macConfig = await loadGpuiDesktopConfig("darwin");
  const linuxConfig = await loadGpuiDesktopConfig("linux");
  assert.equal(
    path.resolve(gpuiDir, "desktop", macConfig.icon),
    path.join(repoRoot, "packages/desktop/assets/icon.icns"),
  );
  assert.equal(
    path.resolve(gpuiDir, "desktop", linuxConfig.icon),
    path.join(repoRoot, "packages/desktop/assets/icon.png"),
  );

  assert.equal(
    await resolveConfiguredAppIcon(gpuiDir, "darwin"),
    path.join(repoRoot, "packages/desktop/assets/icon.icns"),
  );
  assert.equal(
    await resolveConfiguredAppIcon(gpuiDir, "linux"),
    path.join(repoRoot, "packages/desktop/assets/icon.png"),
  );

  // Missing configured icon files must surface an error rather than falling back silently.
  const brokenProject = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-bad-icon-"));
  try {
    mkdirSync(path.join(brokenProject, "desktop"), { recursive: true });
    symlinkSync(path.join(gpuiDir, "node_modules"), path.join(brokenProject, "node_modules"));
    writeFileSync(path.join(brokenProject, "app.json"), '{"name":"Paseo"}\n');
    writeFileSync(path.join(brokenProject, "package.json"), '{"name":"paseo-gpui"}\n');
    writeFileSync(
      path.join(brokenProject, "desktop/desktop.json"),
      JSON.stringify({ identifier: "sh.paseo.gpui", icon: "missing-icon.png" }),
    );
    await assert.rejects(() => resolveConfiguredAppIcon(brokenProject, "linux"), /does not exist/);
  } finally {
    rmSync(brokenProject, { recursive: true, force: true });
  }
});

test("GPUI macOS config declares microphone access for the packaged app", async () => {
  const macConfig = await loadGpuiDesktopConfig("darwin");
  assert.match(macConfig.bundle.macos.infoPlist.NSMicrophoneUsageDescription, /\S/);

  // Developer ID signing (nightly) uses the first plist; the ad-hoc DMG uses the second.
  for (const name of ["entitlements.mac.plist", "entitlements.mac.adhoc.plist"]) {
    const entitlements = parseBooleanEntitlements(
      readFileSync(path.join(gpuiDir, "desktop", name), "utf8"),
    );
    assert.equal(
      entitlements["com.apple.security.device.audio-input"],
      true,
      `${name} must grant the audio-input entitlement`,
    );
  }
});

test("verifyMacosMicrophoneAccess requires the usage description and the audio-input entitlement", () => {
  const entitlements = { "com.apple.security.device.audio-input": true };
  const info = { NSMicrophoneUsageDescription: "Paseo uses the microphone to dictate." };
  verifyMacosMicrophoneAccess(info, entitlements);

  assert.throws(
    () => verifyMacosMicrophoneAccess({}, entitlements),
    /NSMicrophoneUsageDescription/,
  );
  assert.throws(
    () => verifyMacosMicrophoneAccess({ NSMicrophoneUsageDescription: "  " }, entitlements),
    /NSMicrophoneUsageDescription/,
  );
  assert.throws(() => verifyMacosMicrophoneAccess(info, {}), /audio-input/);
  assert.throws(
    () => verifyMacosMicrophoneAccess(info, { "com.apple.security.device.audio-input": false }),
    /audio-input/,
  );
});

test("entitlement plists keep get-task-allow exclusively on the dogfood ad-hoc plist", () => {
  const publicEntitlements = parseBooleanEntitlements(
    readFileSync(path.join(gpuiDir, "desktop/entitlements.mac.plist"), "utf8"),
  );
  assert.equal(Object.hasOwn(publicEntitlements, "com.apple.security.get-task-allow"), false);

  const adhocEntitlements = parseBooleanEntitlements(
    readFileSync(path.join(gpuiDir, "desktop/entitlements.mac.adhoc.plist"), "utf8"),
  );
  assert.equal(Object.hasOwn(adhocEntitlements, "com.apple.security.get-task-allow"), false);

  const dogfoodEntitlements = parseBooleanEntitlements(
    readFileSync(path.join(gpuiDir, "desktop/entitlements.mac.dogfood.plist"), "utf8"),
  );
  assert.deepEqual(dogfoodEntitlements, {
    "com.apple.security.cs.allow-jit": true,
    "com.apple.security.cs.disable-library-validation": true,
    "com.apple.security.device.audio-input": true,
    "com.apple.security.get-task-allow": true,
  });
});

test("verifyMacosDebuggingEntitlements rejects get-task-allow on Developer ID builds and requires it in dogfood mode", () => {
  const developerIdSignature = [
    "Authority=Developer ID Application: Paseo (TEAMID1234)",
    "TeamIdentifier=TEAMID1234",
  ].join("\n");
  const adhocSignature = "Signature=adhoc\nCodeDirectory v=20500 flags=0x10002(adhoc,runtime)";

  // Public / Developer ID without get-task-allow passes.
  verifyMacosDebuggingEntitlements({
    signatureStderr: developerIdSignature,
    entitlements: {
      "com.apple.security.cs.allow-jit": true,
      "com.apple.security.device.audio-input": true,
    },
    dogfood: false,
    binaryName: "Paseo GPUI",
  });

  // Public / Developer ID with get-task-allow=true or false fails.
  assert.throws(
    () =>
      verifyMacosDebuggingEntitlements({
        signatureStderr: developerIdSignature,
        entitlements: { "com.apple.security.get-task-allow": true },
        dogfood: false,
        binaryName: "Paseo GPUI",
      }),
    /get-task-allow/,
  );
  assert.throws(
    () =>
      verifyMacosDebuggingEntitlements({
        signatureStderr: developerIdSignature,
        entitlements: { "com.apple.security.get-task-allow": false },
        dogfood: false,
        binaryName: "libv8.dylib",
      }),
    /libv8\.dylib.*get-task-allow/,
  );

  // Ad-hoc without --dogfood is allowed to omit or include get-task-allow.
  verifyMacosDebuggingEntitlements({
    signatureStderr: adhocSignature,
    entitlements: {},
    dogfood: false,
    binaryName: "Paseo GPUI",
  });
  verifyMacosDebuggingEntitlements({
    signatureStderr: adhocSignature,
    entitlements: { "com.apple.security.get-task-allow": true },
    dogfood: false,
    binaryName: "Paseo GPUI",
  });

  // --dogfood also rejects Developer ID signatures carrying get-task-allow.
  assert.throws(
    () =>
      verifyMacosDebuggingEntitlements({
        signatureStderr: developerIdSignature,
        entitlements: { "com.apple.security.get-task-allow": true },
        dogfood: true,
        binaryName: "Paseo GPUI",
      }),
    /Developer ID.*get-task-allow/,
  );

  // --dogfood requires get-task-allow === true.
  verifyMacosDebuggingEntitlements({
    signatureStderr: adhocSignature,
    entitlements: { "com.apple.security.get-task-allow": true },
    dogfood: true,
    binaryName: "Paseo GPUI",
  });
  assert.throws(
    () =>
      verifyMacosDebuggingEntitlements({
        signatureStderr: adhocSignature,
        entitlements: {},
        dogfood: true,
        binaryName: "Paseo GPUI",
      }),
    /get-task-allow/,
  );
  assert.throws(
    () =>
      verifyMacosDebuggingEntitlements({
        signatureStderr: adhocSignature,
        entitlements: { "com.apple.security.get-task-allow": false },
        dogfood: true,
        binaryName: "Paseo GPUI",
      }),
    /get-task-allow/,
  );
});

test("verifyMacosUnstrippedSymbols accepts defined Rust symbols and rejects stripped binaries", () => {
  verifyMacosUnstrippedSymbols("/fake/react-native-gpui-paseo-gpui", {
    readSymbols: () =>
      [
        "0000000100001000 T _main",
        "0000000100123456 t __ZN17react_native_gpui7desktop4main17h0123456789abcdefE",
      ].join("\n"),
  });

  // Rust v0 mangling also keeps crate name react_native_gpui.
  verifyMacosUnstrippedSymbols("/fake/react-native-gpui-paseo-gpui", {
    readSymbols: () => "0000000100123456 t _RNvCs12345_17react_native_gpui3run\n",
  });

  assert.throws(
    () =>
      verifyMacosUnstrippedSymbols("/fake/react-native-gpui-paseo-gpui", {
        readSymbols: () => ["0000000100001000 T _main", "                 U _malloc"].join("\n"),
      }),
    /stripped|react_native_gpui/i,
  );

  // External-only (`T`) symbols survive `strip -x`, so they must not satisfy the local check.
  assert.throws(
    () =>
      verifyMacosUnstrippedSymbols("/fake/react-native-gpui-paseo-gpui", {
        readSymbols: () => "0000000100123456 T _react_native_gpui_init\n",
      }),
    /stripped|react_native_gpui/i,
  );

  // Undefined imports must not satisfy the unstripped check.
  assert.throws(
    () =>
      verifyMacosUnstrippedSymbols("/fake/react-native-gpui-paseo-gpui", {
        readSymbols: () => "                 U _react_native_gpui_init\n",
      }),
    /stripped|react_native_gpui/i,
  );
});

test(
  "applyMacosInfoPlist merges the desktop.json Info.plist keys into the bundle",
  { skip: process.platform !== "darwin" },
  async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-mac-info-plist-"));
    try {
      const app = createFakeMacosApp(tempDir);
      assert.equal(readBundleInfoPlist(app.appPath).NSMicrophoneUsageDescription, undefined);

      await applyMacosInfoPlist(app.appPath, {
        env: { PASEO_GPUI_VERSION: "0.23.2-nightly.20261229.2" },
      });

      const info = readBundleInfoPlist(app.appPath);
      const configured = (await loadGpuiDesktopConfig("darwin")).bundle.macos.infoPlist;
      assert.equal(info.NSMicrophoneUsageDescription, configured.NSMicrophoneUsageDescription);
      assert.equal(info.CFBundleShortVersionString, "0.23.2-nightly.20261229.2");
      assert.equal(info.CFBundleIdentifier, "sh.paseo.gpui");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
);

test("verifyMacosAppIcon accepts canonical Paseo .icns (with and without Assets.car)", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-mac-icon-ok-"));
  try {
    const legacy = createFakeMacosApp(tempDir, { bundleName: "Legacy.app" });
    const legacyResult = verifyMacosAppIcon(legacy.appPath, { info: legacy.info });
    assert.equal(legacyResult.hasAssetsCar, false);

    // Standalone verification must still work from a clean checkout before gpui:install.
    verifyMacosAppIcon(legacy.appPath, {
      info: legacy.info,
      defaultIconPngPath: path.join(tempDir, "missing-cli-default-icon.png"),
    });

    const stemOnly = createFakeMacosApp(tempDir, {
      bundleName: "StemOnly.app",
      iconFileName: "icon@2x.icns",
      plistIconFile: "icon@2x",
    });
    verifyMacosAppIcon(stemOnly.appPath, { info: stemOnly.info });

    const glass = createFakeMacosApp(tempDir, {
      bundleName: "Glass.app",
      iconName: "Icon",
      assetsCarBytes: JSON.stringify([{ Name: "Icon", AssetType: "Icon Image" }]),
    });
    const glassResult = verifyMacosAppIcon(glass.appPath, {
      info: glass.info,
      requireAssetCatalog: true,
      inspectAssetCatalog: (carPath) => JSON.parse(readFileSync(carPath, "utf8")),
    });
    assert.equal(glassResult.hasAssetsCar, true);

    if (process.platform === "darwin") {
      const parsedFromPlutil = readBundleInfoPlist(glass.appPath);
      assert.equal(parsedFromPlutil.CFBundleIconName, "Icon");
      assert.equal(parsedFromPlutil.CFBundleIconFile, "icon@2x.icns");
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("verifyMacosAppIcon rejects missing icons, mismatched icons, wrong catalog names, and default-icon fallback", () => {
  assert.ok(
    existsSync(DEFAULT_CLI_ICON_PNG_PATH),
    `Missing ${DEFAULT_CLI_ICON_PNG_PATH}; run npm run gpui:install before running GPUI packaging tests`,
  );
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-mac-icon-bad-"));
  try {
    const missingKey = createFakeMacosApp(tempDir, {
      bundleName: "MissingKey.app",
      plistIconFile: null,
    });
    assert.throws(
      () => verifyMacosAppIcon(missingKey.appPath, { info: missingKey.info }),
      /CFBundleIconFile/,
    );

    const missingFile = createFakeMacosApp(tempDir, {
      bundleName: "MissingFile.app",
      icnsBytes: null,
    });
    assert.throws(
      () => verifyMacosAppIcon(missingFile.appPath, { info: missingFile.info }),
      /missing CFBundleIconFile/,
    );

    const defaultIcns = buildIcnsWithChunk("ic10", readFileSync(DEFAULT_CLI_ICON_PNG_PATH));
    const fallback = createFakeMacosApp(tempDir, {
      bundleName: "Fallback.app",
      icnsBytes: defaultIcns,
    });
    assert.throws(
      () => verifyMacosAppIcon(fallback.appPath, { info: fallback.info }),
      /default-icon\.png/,
    );

    const wrongIcns = createFakeMacosApp(tempDir, {
      bundleName: "WrongIcon.app",
      icnsBytes: buildIcnsWithChunk("ic10", Buffer.from("not-paseo-icon")),
    });
    assert.throws(
      () => verifyMacosAppIcon(wrongIcns.appPath, { info: wrongIcns.info }),
      /does not match canonical/,
    );

    const danglingCatalogName = createFakeMacosApp(tempDir, {
      bundleName: "DanglingName.app",
      iconName: "Icon",
    });
    assert.throws(
      () => verifyMacosAppIcon(danglingCatalogName.appPath, { info: danglingCatalogName.info }),
      /Assets\.car is missing/,
    );

    const missingCatalogName = createFakeMacosApp(tempDir, {
      bundleName: "MissingName.app",
      assetsCarBytes: JSON.stringify([{ Name: "Icon" }]),
    });
    assert.throws(
      () => verifyMacosAppIcon(missingCatalogName.appPath, { info: missingCatalogName.info }),
      /missing CFBundleIconName/,
    );

    const wrongCatalogName = createFakeMacosApp(tempDir, {
      bundleName: "WrongCatalogName.app",
      iconName: "WrongIcon",
      assetsCarBytes: JSON.stringify([{ Name: "Icon", AssetType: "Icon Image" }]),
    });
    assert.throws(
      () =>
        verifyMacosAppIcon(wrongCatalogName.appPath, {
          info: wrongCatalogName.info,
          requireAssetCatalog: true,
          inspectAssetCatalog: (carPath) => JSON.parse(readFileSync(carPath, "utf8")),
        }),
      /does not contain CFBundleIconName "WrongIcon"/,
    );

    const noCatalog = createFakeMacosApp(tempDir, { bundleName: "NoCatalog.app" });
    assert.throws(
      () =>
        verifyMacosAppIcon(noCatalog.appPath, {
          info: noCatalog.info,
          requireAssetCatalog: true,
        }),
      /Asset Catalog/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("stageLinuxDesktopAssets, verifyLinuxDesktopAssets, and symlinked Linux launcher work as installed", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-linux-icon-"));
  try {
    const pkgDir = path.join(tempDir, "paseo-gpui-linux-x64");
    const binaryName = "react-native-gpui-paseo-gpui";
    const binDir = path.join(pkgDir, "bin");
    const resourceDir = path.join(pkgDir, "lib", binaryName);
    mkdirSync(binDir, { recursive: true });
    mkdirSync(resourceDir, { recursive: true });

    stageLinuxDesktopAssets(pkgDir, resourceDir, repoRoot);
    verifyLinuxDesktopAssets(pkgDir, binaryName, repoRoot);

    // Simulate extracting the archive and symlinking ~/.local/bin/paseo-gpui -> <pkg>/paseo-gpui.
    writeFileSync(path.join(binDir, "paseo-gpui"), renderLinuxLauncher(binaryName), {
      mode: 0o755,
    });
    symlinkSync("bin/paseo-gpui", path.join(pkgDir, "paseo-gpui"));
    writeFileSync(path.join(binDir, binaryName), '#!/bin/sh\nprintf "launched:%s\\n" "$*"\n', {
      mode: 0o755,
    });

    const pathBinDir = path.join(tempDir, "local-bin");
    mkdirSync(pathBinDir, { recursive: true });
    symlinkSync(path.join(pkgDir, "paseo-gpui"), path.join(pathBinDir, "paseo-gpui"));

    const output = execFileSync("paseo-gpui", ["--probe-arg"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${pathBinDir}:${process.env.PATH}` },
    });
    assert.equal(output.trim(), "launched:--probe-arg");

    writeFileSync(
      path.join(pkgDir, "share/icons/hicolor/512x512/apps/sh.paseo.gpui.png"),
      Buffer.from("corrupted"),
    );
    assert.throws(() => verifyLinuxDesktopAssets(pkgDir, binaryName, repoRoot), /does not match/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("GPUI desktop config registers paseo URL scheme and enables single-instance", async () => {
  const macConfig = await loadGpuiDesktopConfig("darwin");
  const linuxConfig = await loadGpuiDesktopConfig("linux");
  assert.deepEqual(macConfig.urlSchemes, ["paseo"]);
  assert.deepEqual(linuxConfig.urlSchemes, ["paseo"]);
  assert.equal(macConfig.singleInstance, true);
  assert.equal(linuxConfig.singleInstance, true);
});

test("Linux desktop entry registers paseo URL handler and passes %u", () => {
  const entry = renderLinuxDesktopEntry();
  const lines = entry.split("\n");
  assert.ok(lines.includes("Exec=paseo-gpui %u"), `Expected Exec=paseo-gpui %u in:\n${entry}`);
  assert.ok(
    lines.includes("MimeType=x-scheme-handler/paseo;"),
    `Expected MimeType=x-scheme-handler/paseo; in:\n${entry}`,
  );
});

test("resolveGpuiAppVersion reads real Paseo version and overrides for nightly/release builds", () => {
  const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(resolveGpuiAppVersion({ env: {}, repoRoot }), rootPkg.version);
  assert.equal(
    resolveGpuiAppVersion({
      env: { PASEO_GPUI_VERSION: "0.23.2-nightly.20261229.2" },
      repoRoot,
    }),
    "0.23.2-nightly.20261229.2",
  );
  assert.throws(
    () => resolveGpuiAppVersion({ env: { PASEO_GPUI_VERSION: "0.0.0" }, repoRoot }),
    /0\.0\.0/,
  );
  assert.throws(
    () => resolveGpuiAppVersion({ env: { PASEO_GPUI_VERSION: "not-a-version" }, repoRoot }),
    /Invalid GPUI app version/,
  );
});

test("verifyMacosUrlSchemes and verifyMacosAppVersion validate CFBundleURLTypes and version", () => {
  verifyMacosUrlSchemes({
    CFBundleURLTypes: [
      {
        CFBundleURLName: "sh.paseo.gpui paseo",
        CFBundleTypeRole: "Editor",
        CFBundleURLSchemes: ["paseo"],
      },
    ],
  });
  assert.throws(() => verifyMacosUrlSchemes({}), /CFBundleURLTypes/);
  assert.throws(
    () => verifyMacosUrlSchemes({ CFBundleURLTypes: [{ CFBundleURLSchemes: ["other"] }] }),
    /paseo/,
  );

  verifyMacosAppVersion({ CFBundleShortVersionString: "0.23.1" });
  verifyMacosAppVersion({ CFBundleShortVersionString: "0.23.2-nightly.20261229.2" });
  assert.throws(() => verifyMacosAppVersion({}), /CFBundleShortVersionString/);
  assert.throws(() => verifyMacosAppVersion({ CFBundleShortVersionString: "0.0.0" }), /0\.0\.0/);
  assert.throws(
    () => verifyMacosAppVersion({ CFBundleShortVersionString: "dev" }),
    /CFBundleShortVersionString/,
  );
});

test("verifyAsciiBundle accepts pure-ASCII bundles and rejects non-ASCII bytes with offset and snippet", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-ascii-bundle-"));
  try {
    const asciiBundle = path.join(tempDir, "ascii.bundle");
    writeFileSync(asciiBundle, "const re = /(?:\\uC785\\uB2C8\\uB2E4|\\uC774\\uB2E4)/;\n");
    verifyAsciiBundle(asciiBundle);

    const utf8Bundle = path.join(tempDir, "utf8.bundle");
    writeFileSync(utf8Bundle, "const re = /(?:입니다|이다)/;\n");
    const expectedOffset = Buffer.from("const re = /(?:").length;
    assert.throws(
      () => verifyAsciiBundle(utf8Bundle),
      (error) => {
        assert.match(error.message, /pure ASCII/);
        assert.match(error.message, new RegExp(`offset ${expectedOffset}\\b`));
        assert.match(error.message, /0xEC/);
        assert.match(error.message, /입니다/);
        return true;
      },
    );

    assert.throws(
      () => verifyAsciiBundle(path.join(tempDir, "missing.bundle")),
      /Missing GPUI JS bundle/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
