import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Load the copies the Expo CLI uses for prebuild, not older hoisted ones.
const requireFromExpo = createRequire(require.resolve("expo/package.json"));
const requireFromExpoCli = createRequire(requireFromExpo.resolve("@expo/cli/package.json"));
const { getPrebuildConfigAsync } = requireFromExpoCli("@expo/prebuild-config");
const { compileModsAsync } = requireFromExpoCli(
  "@expo/config-plugins/build/plugins/mod-compiler.js",
);

interface ManifestEntry {
  $: Record<string, string>;
}

const originalFdroidFlag = process.env.PASEO_FDROID_BUILD;

describe("Android bundled monospace fonts", () => {
  it("packages all four React Native styles without changing unrelated assets", async () => {
    const { copyAndroidMonospaceFonts } = require("./plugins/with-android-monospace");
    const androidRoot = await mkdtemp(path.join(tmpdir(), "paseo-monospace-"));
    try {
      await copyAndroidMonospaceFonts({ projectRoot: __dirname, platformProjectRoot: androidRoot });
      const fonts = path.join(androidRoot, "app/src/main/assets/fonts");
      await writeFile(path.join(fonts, "unrelated.ttf"), "unrelated asset");
      await writeFile(path.join(fonts, "monospace.ttf"), "stale build");
      await copyAndroidMonospaceFonts({ projectRoot: __dirname, platformProjectRoot: androidRoot });
      expect((await readdir(fonts)).sort()).toEqual([
        "RobotoMono-OFL.txt",
        "monospace.ttf",
        "monospace_bold.ttf",
        "monospace_bold_italic.ttf",
        "monospace_italic.ttf",
        "unrelated.ttf",
      ]);
      const variants = [
        ["monospace.ttf", "RobotoMono-Regular.ttf"],
        ["monospace_bold.ttf", "RobotoMono-Bold.ttf"],
        ["monospace_italic.ttf", "RobotoMono-Italic.ttf"],
        ["monospace_bold_italic.ttf", "RobotoMono-BoldItalic.ttf"],
        ["RobotoMono-OFL.txt", "OFL.txt"],
      ];
      for (const [asset, source] of variants) {
        expect(await readFile(path.join(fonts, asset))).toEqual(
          await readFile(path.join(__dirname, "assets/fonts/roboto-mono", source)),
        );
      }
      expect(await readFile(path.join(fonts, "unrelated.ttf"), "utf8")).toBe("unrelated asset");
    } finally {
      await rm(androidRoot, { recursive: true, force: true });
    }
  });

  it("fails prebuild when the bundled font is missing", async () => {
    const { copyAndroidMonospaceFonts } = require("./plugins/with-android-monospace");
    const projectRoot = await mkdtemp(path.join(tmpdir(), "paseo-missing-font-"));
    try {
      await expect(
        copyAndroidMonospaceFonts({
          projectRoot,
          platformProjectRoot: path.join(projectRoot, "android"),
        }),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});

async function resolveAndroidManifest() {
  const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["android"] });
  await compileModsAsync(exp, {
    projectRoot: __dirname,
    introspect: true,
    platforms: ["android"],
    assertMissingModProviders: false,
  });
  return exp._internal.modResults.android.manifest.manifest;
}

interface StyleItem {
  $: { name: string };
  _: string;
}

interface StyleGroup {
  $: { name: string };
  item?: StyleItem[];
}

async function resolveAndroidAppThemeItems(): Promise<Record<string, string>> {
  const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["android"] });
  await compileModsAsync(exp, {
    projectRoot: __dirname,
    introspect: true,
    platforms: ["android"],
    assertMissingModProviders: false,
  });
  const styles: StyleGroup[] = exp._internal.modResults.android.styles.resources.style;
  const appTheme = styles.find((style) => style.$.name === "AppTheme");
  return Object.fromEntries((appTheme?.item ?? []).map((item) => [item.$.name, item._]));
}

describe("Android app config", () => {
  afterEach(() => {
    if (originalFdroidFlag === undefined) {
      delete process.env.PASEO_FDROID_BUILD;
    } else {
      process.env.PASEO_FDROID_BUILD = originalFdroidFlag;
    }
  });

  it.each([
    ["Google Play", "0"],
    ["F-Droid", "1"],
  ])(
    "%s build installs on devices without a camera",
    async (_build, fdroidFlag) => {
      process.env.PASEO_FDROID_BUILD = fdroidFlag;
      const manifest = await resolveAndroidManifest();
      const permissions = (manifest["uses-permission"] ?? []).map(
        (entry: ManifestEntry) => entry.$["android:name"],
      );
      const features = (manifest["uses-feature"] ?? []).map((entry: ManifestEntry) => entry.$);

      expect(permissions).toContain("android.permission.CAMERA");
      expect(features).toEqual(
        expect.arrayContaining([
          { "android:name": "android.hardware.camera", "android:required": "false" },
          { "android:name": "android.hardware.camera.autofocus", "android:required": "false" },
        ]),
      );
    },
    30_000,
  );

  // Without it, a dark device paints AppCompat's #303030 between the splash and the first screen.
  it("paints the app window in the splash colour", async () => {
    const appTheme = await resolveAndroidAppThemeItems();
    expect(appTheme["android:windowBackground"]).toBe("@color/splashscreen_background");
  }, 30_000);
});

it("follows system rotation on Android", async () => {
  const manifest = await resolveAndroidManifest();
  const activity = manifest.application[0].activity.find(
    (entry: ManifestEntry) => entry.$["android:name"] === ".MainActivity",
  );
  expect(activity.$["android:screenOrientation"]).toBe("unspecified");
}, 30_000);

it("allows all orientations on iPhone and iPad", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-ios-config-"));
  try {
    const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["ios"] });
    await compileModsAsync(exp, {
      projectRoot: root,
      introspect: true,
      platforms: ["ios"],
      assertMissingModProviders: false,
    });
    const plist = exp._internal.modResults.ios.infoPlist;
    const orientations = [
      "UIInterfaceOrientationPortrait",
      "UIInterfaceOrientationPortraitUpsideDown",
      "UIInterfaceOrientationLandscapeLeft",
      "UIInterfaceOrientationLandscapeRight",
    ];
    expect(plist.UISupportedInterfaceOrientations).toEqual(orientations);
    expect(plist["UISupportedInterfaceOrientations~ipad"]).toEqual(orientations);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// Scene startup is the integration boundary for the iOS keyboard window.
describe("hardware keyboard scene integration", () => {
  it("installs observation after Expo creates the scene window and is idempotent", () => {
    const {
      configureHardwareKeyboardAppDelegate,
    } = require("./modules/paseo-hardware-keyboard/app.plugin.js");
    const source =
      "import Expo\nclass Scene {\n  super.scene(scene, willConnectTo: session, options: connectionOptions)\n}\n";
    const configured = configureHardwareKeyboardAppDelegate(source);
    expect(configured).toContain("import PaseoHardwareKeyboard");
    expect(configured).toContain("PaseoHardwareKeyboardWindow.observing(window)");
    expect(configured.indexOf("super.scene")).toBeLessThan(
      configured.indexOf(".observing(window)"),
    );
    expect(configureHardwareKeyboardAppDelegate(configured)).toBe(configured);
  });
});

// Android Bold text bolds unstyled text at draw time after React Native measured it
// unbolded, which clips trailing words (#4057, #10152, #10850). The activity must opt out
// with a sparse Configuration() so other configuration fields still update live.
describe("Android Bold text opt-out", () => {
  const {
    configureIgnoreBoldTextMainActivity,
  } = require("./plugins/with-android-ignore-bold-text.js");
  const {
    configureDisplayMetricsActivity,
  } = require("./modules/paseo-display-metrics/app.plugin.js");
  const mainActivity = [
    "package sh.paseo",
    "import expo.modules.splashscreen.SplashScreenManager",
    "",
    "import android.os.Build",
    "import android.os.Bundle",
    "",
    "import com.facebook.react.ReactActivity",
    "",
    "class MainActivity : ReactActivity() {",
    "  override fun onCreate(savedInstanceState: Bundle?) {",
    "    super.onCreate(null)",
    "  }",
    "}",
    "",
  ].join("\n");

  it("zeroes fontWeightAdjustment on a sparse Configuration before attaching and is idempotent", () => {
    const configured = configureIgnoreBoldTextMainActivity(mainActivity);
    expect(configured).toMatch(/^import android\.content\.Context$/m);
    expect(configured).toMatch(/^import android\.content\.res\.Configuration$/m);
    expect(configured).toContain("override fun attachBaseContext(newBase: Context)");
    expect(configured).toContain("val override = Configuration()");
    expect(configured).not.toContain("Configuration(configuration)");
    expect(configured).toContain("override.fontWeightAdjustment = 0");
    expect(configured).toContain(
      "super.attachBaseContext(newBase.createConfigurationContext(override))",
    );
    expect(configured.indexOf("attachBaseContext")).toBeLessThan(configured.indexOf("onCreate"));
    expect(configureIgnoreBoldTextMainActivity(configured)).toBe(configured);
  });

  it("composes cleanly with withAndroidDisplayMetrics in both plugin orders", () => {
    const displayFirst = configureIgnoreBoldTextMainActivity(
      configureDisplayMetricsActivity(mainActivity),
    );
    const boldFirst = configureDisplayMetricsActivity(
      configureIgnoreBoldTextMainActivity(mainActivity),
    );

    for (const configured of [displayFirst, boldFirst]) {
      expect(configured).toContain("override fun attachBaseContext(newBase: Context)");
      expect(configured).toContain("val override = Configuration()");
      expect(configured).toContain("override.fontWeightAdjustment = 0");
      expect(configured).toContain("override fun onContentChanged()");
      expect(configured).toContain(
        "override fun onConfigurationChanged(newConfig: android.content.res.Configuration)",
      );
      expect(configured).toContain(
        "sh.paseo.displaymetrics.PaseoDisplayMetrics.syncWithWindow(this)",
      );
      expect(configureIgnoreBoldTextMainActivity(configured)).toBe(configured);
      expect(configureDisplayMetricsActivity(configured)).toBe(configured);
    }
  });

  it("fails the prebuild when the MainActivity template changes shape", () => {
    expect(() => configureIgnoreBoldTextMainActivity("package sh.paseo\n")).toThrow(
      /MainActivity class declaration/,
    );
  });

  it("fails the prebuild rather than duplicate an existing attachBaseContext override", () => {
    const withExistingOverride = mainActivity.replace(
      "override fun onCreate",
      "override fun attachBaseContext(newBase: Context) { super.attachBaseContext(newBase) }\n\n  override fun onCreate",
    );
    expect(() => configureIgnoreBoldTextMainActivity(withExistingOverride)).toThrow(
      /existing attachBaseContext override/,
    );
  });

  it("is registered in the app config", async () => {
    const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["android"] });
    // Expo records function plugins by name.
    expect(exp.plugins).toContain("withAndroidIgnoreBoldText");
  }, 30_000);
});

describe("app icons", () => {
  it("copies the iOS Icon Composer bundle during prebuild", async () => {
    const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join, resolve } = await import("node:path");
    const prevCwd = process.cwd();
    const root = mkdtempSync(join(tmpdir(), "paseo-ios-icons-"));
    try {
      symlinkSync(resolve(__dirname, "assets"), join(root, "assets"));
      mkdirSync(join(root, "ios/Paseo.xcodeproj"), { recursive: true });
      mkdirSync(join(root, "ios/Paseo"), { recursive: true });
      writeFileSync(join(root, "ios/Paseo/AppDelegate.swift"), "import Expo\n");
      writeFileSync(join(root, "ios/Paseo/Paseo-Bridging-Header.h"), "");
      writeFileSync(join(root, "ios/Podfile"), "");
      writeFileSync(join(root, "ios/Podfile.properties.json"), "{}");

      const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["ios"] });
      expect(exp.ios?.icon).toBe("./assets/images/Paseo.icon");
      expect(exp.icon).toBe("./assets/images/icon.png");
      exp.mods = { ios: { dangerous: exp.mods.ios.dangerous } };
      process.chdir(root);
      await compileModsAsync(exp, {
        projectRoot: root,
        platforms: ["ios"],
        assertMissingModProviders: false,
      });

      const copiedBundle = join(root, "ios/Paseo/Paseo.icon");
      const iconJson = JSON.parse(readFileSync(join(copiedBundle, "icon.json"), "utf8"));
      const layer = iconJson.groups?.[0]?.layers?.[0]?.["image-name"];
      expect(layer).toBe("butterfly.svg");
      expect(existsSync(join(copiedBundle, "Assets", layer))).toBe(true);
      expect(existsSync(resolve(__dirname, exp.icon as string))).toBe(true);
    } finally {
      process.chdir(prevCwd);
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("generates Android adaptive foreground, monochrome, and background icon resources during prebuild", async () => {
    const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join, resolve } = await import("node:path");
    const prevCwd = process.cwd();
    const root = mkdtempSync(join(tmpdir(), "paseo-android-icons-"));
    try {
      symlinkSync(resolve(__dirname, "assets"), join(root, "assets"));
      mkdirSync(join(root, "android/app/src/main/res/values"), { recursive: true });
      mkdirSync(join(root, "android/app/src/main/java/sh/paseo"), { recursive: true });
      writeFileSync(
        join(root, "android/app/src/main/res/values/colors.xml"),
        "<resources></resources>\n",
      );
      writeFileSync(join(root, "android/app/proguard-rules.pro"), "");
      writeFileSync(
        join(root, "android/app/src/main/java/sh/paseo/MainApplication.kt"),
        "package sh.paseo\nclass MainApplication\n",
      );

      const { exp } = await getPrebuildConfigAsync(__dirname, { platforms: ["android"] });
      exp.mods = {
        android: {
          colors: exp.mods.android.colors,
          dangerous: exp.mods.android.dangerous,
        },
      };
      process.chdir(root);
      await compileModsAsync(exp, {
        projectRoot: root,
        platforms: ["android"],
        assertMissingModProviders: false,
      });

      const resDir = join(root, "android/app/src/main/res");
      const colorsXml = readFileSync(join(resDir, "values/colors.xml"), "utf8");
      expect(colorsXml).toContain('<color name="iconBackground">#000000</color>');

      for (const file of ["ic_launcher.xml", "ic_launcher_round.xml"]) {
        const xml = readFileSync(join(resDir, "mipmap-anydpi-v26", file), "utf8");
        expect(xml).toContain('<background android:drawable="@color/iconBackground"/>');
        expect(xml).toContain('<foreground android:drawable="@mipmap/ic_launcher_foreground"/>');
        expect(xml).toContain('<monochrome android:drawable="@mipmap/ic_launcher_monochrome"/>');
      }

      expect(existsSync(join(resDir, "mipmap-xxxhdpi/ic_launcher_foreground.webp"))).toBe(true);
      expect(existsSync(join(resDir, "mipmap-xxxhdpi/ic_launcher_monochrome.webp"))).toBe(true);
    } finally {
      process.chdir(prevCwd);
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("declares separate any and maskable PWA icons that exist on disk", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const manifest = JSON.parse(readFileSync(resolve(__dirname, "public/manifest.json"), "utf8"));
    const purposes = manifest.icons.map((icon: { purpose: string }) => icon.purpose);
    expect(purposes).toContain("any");
    expect(purposes).toContain("maskable");
    expect(purposes).not.toContain("any maskable");
    for (const icon of manifest.icons) {
      expect(existsSync(resolve(__dirname, "public", icon.src.replace(/^\//, "")))).toBe(true);
    }
  });
});
