import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const requireFromTest = createRequire(import.meta.url);

function parseBooleanEntitlementKeys(plistPath: string): string[] {
  const xml = readFileSync(plistPath, "utf8");
  const keys: string[] = [];
  const pattern = /<key>([^<]+)<\/key>\s*<(true|false)\/>/g;
  for (const match of xml.matchAll(pattern)) {
    if (match[2] === "true") {
      keys.push(match[1]!);
    }
  }
  return keys.sort();
}

function writeExecutable(filePath: string, contents: string): void {
  writeFileSync(filePath, contents, "utf8");
  chmodSync(filePath, 0o755);
}

function createFakeMacBundle(options: {
  includePluginHelper: boolean;
  includeGenericHelper?: boolean;
}): {
  root: string;
  shimPath: string;
} {
  const root = mkdtempSync(join(tmpdir(), "paseo-cli-shim-test-"));
  const appPath = join(root, "Paseo.app");
  const contentsPath = join(appPath, "Contents");
  const resourcesPath = join(contentsPath, "Resources");
  const shimPath = join(resourcesPath, "bin", "paseo");
  const mainPath = join(contentsPath, "MacOS", "Paseo");
  const genericHelperPath = join(
    contentsPath,
    "Frameworks",
    "Paseo Helper.app",
    "Contents",
    "MacOS",
    "Paseo Helper",
  );
  const pluginHelperPath = join(
    contentsPath,
    "Frameworks",
    "Paseo Helper (Plugin).app",
    "Contents",
    "MacOS",
    "Paseo Helper (Plugin)",
  );

  mkdirSync(dirname(shimPath), { recursive: true });
  mkdirSync(dirname(mainPath), { recursive: true });
  copyFileSync(join(packageRoot, "bin", "paseo"), shimPath);
  chmodSync(shimPath, 0o755);

  writeExecutable(mainPath, "#!/bin/sh\necho main-executable\n");

  if (options.includeGenericHelper) {
    mkdirSync(dirname(genericHelperPath), { recursive: true });
    writeExecutable(genericHelperPath, "#!/bin/sh\necho generic-helper-executable\n");
  }

  if (options.includePluginHelper) {
    mkdirSync(dirname(pluginHelperPath), { recursive: true });
    writeExecutable(
      pluginHelperPath,
      [
        "#!/bin/sh",
        'printf "plugin-helper env=%s/%s cli=%s\\n" "$ELECTRON_RUN_AS_NODE" "$PASEO_NODE_ENV" "$PASEO_CLI"',
        'printf "args=%s\\n" "$*"',
        "",
      ].join("\n"),
    );
  }

  return { root, shimPath };
}

describe("desktop packaging", () => {
  it("uses an Electron runtime whose Squirrel handoff explicitly wakes ShipIt", () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
    };
    const electronVersion = pkg.devDependencies?.electron ?? "0.0.0";
    const electronMajor = Number(electronVersion.split(".")[0]);

    expect(electronMajor).toBeGreaterThanOrEqual(44);
  });

  it("requires macOS 13 or newer in the packaged application", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain('minimumSystemVersion: "13.0.0"');
  });

  it("unpacks server zsh shell integration files for external shells", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain(
      "node_modules/@getpaseo/server/dist/server/terminal/shell-integration/**/*",
    );
    expect(config).not.toContain(
      "node_modules/@getpaseo/server/dist/src/terminal/shell-integration/**/*",
    );
  });

  it("excludes package debug/source files from the packaged app", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("!**/*.map");
    expect(config).toContain("!node_modules/@getpaseo/*/src/**");
    expect(config).toContain("!node_modules/@getpaseo/**/*.test.*");
    expect(config).toContain("!node_modules/@getpaseo/**/*.spec.*");
  });

  it("excludes the bundled daemon web UI from the packaged app", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("!node_modules/@getpaseo/server/dist/server/web-ui/**");
  });

  it("uses the server skill catalog without a duplicate desktop resource", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
    const serverPackage = readFileSync(join(packageRoot, "..", "server", "package.json"), "utf8");
    const runtimeTrace = readFileSync(
      join(packageRoot, "..", "..", "scripts", "trace-daemon.mjs"),
      "utf8",
    );

    expect(config).not.toContain("from: ../../skills");
    expect(serverPackage).toContain("fs.rmSync('dist/server/skills',{recursive:true,force:true})");
    expect(serverPackage).toContain("fs.cpSync('../../skills','dist/server/skills'");
    expect(runtimeTrace).toContain('"packages/server/dist/server/skills/**"');
  });

  it("registers Paseo agent links with the operating system", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");

    expect(config).toContain("name: Paseo agent link");
    expect(config).toContain("- paseo");
  });

  // electron-builder packs production dependencies declared in package.json into
  // app.asar. Runtime code in runtime-paths.ts and bin/paseo dynamically resolves
  // these workspace packages by string, so static analysis (TypeScript, Knip) cannot
  // see the link. If a runtime-required workspace dep is dropped from
  // dependencies, the build still succeeds but ships a broken bundle. This
  // assertion is the safety net.
  it("declares all workspace packages required at runtime", () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const deps = pkg.dependencies ?? {};

    for (const required of ["@getpaseo/cli", "@getpaseo/server"]) {
      expect(deps[required], `${required} must be declared in dependencies`).toBe("*");
    }
  });

  it("launches the packaged macOS CLI through Helper (Plugin) instead of the main app or generic Helper", () => {
    if (process.platform === "win32") return;

    const bundle = createFakeMacBundle({
      includePluginHelper: true,
      includeGenericHelper: true,
    });
    try {
      const result = spawnSync(bundle.shimPath, ["--version"], { encoding: "utf8" });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`plugin-helper env=1/production cli=${bundle.shimPath}`);
      expect(result.stdout).toContain("node-entrypoint-runner.js");
      expect(result.stdout).toContain("node-script");
      expect(result.stdout).toContain("@getpaseo/cli/dist/index.js");
      expect(result.stdout).toContain("--version");
      expect(result.stdout).not.toContain("main-executable");
      expect(result.stdout).not.toContain("generic-helper-executable");
    } finally {
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("fails packaged macOS CLI startup when Helper (Plugin) is missing", () => {
    if (process.platform === "win32") return;

    const bundle = createFakeMacBundle({
      includePluginHelper: false,
      includeGenericHelper: true,
    });
    try {
      const result = spawnSync(bundle.shimPath, ["--version"], { encoding: "utf8" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Bundled Paseo Helper (Plugin) executable not found");
      expect(result.stdout).not.toContain("main-executable");
      expect(result.stdout).not.toContain("generic-helper-executable");
    } finally {
      rmSync(bundle.root, { recursive: true, force: true });
    }
  });

  it("scopes macOS disable-library-validation to Helper (Plugin) while keeping main app and other helpers library-validated", () => {
    const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
    expect(config).toContain("hardenedRuntime: true");
    expect(config).toContain("sign: ./scripts/mac-sign.js");
    expect(config).toContain("entitlements: build/entitlements.mac.plist");
    expect(config).toContain("entitlementsInherit: build/entitlements.mac.inherit.plist");

    const appEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.plist"),
    );
    const inheritEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.inherit.plist"),
    );
    const pluginEntitlements = parseBooleanEntitlementKeys(
      join(packageRoot, "build", "entitlements.mac.plugin.plist"),
    );

    expect(appEntitlements).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.device.audio-input",
    ]);
    expect(appEntitlements).not.toContain("com.apple.security.cs.disable-library-validation");
    expect(appEntitlements).not.toContain("com.apple.security.cs.allow-unsigned-executable-memory");

    expect(inheritEntitlements).toEqual(["com.apple.security.cs.allow-jit"]);
    expect(inheritEntitlements).not.toContain("com.apple.security.cs.disable-library-validation");
    expect(inheritEntitlements).not.toContain("com.apple.security.device.audio-input");

    expect(pluginEntitlements).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.cs.disable-library-validation",
    ]);
    for (const key of pluginEntitlements) {
      expect(key).not.toMatch(/^com\.apple\.security\.(device|personal-information|automation)\./);
    }
  });

  it("overrides only Helper (Plugin) entitlements through the mac.sign entry point while preserving electron-builder defaults", async () => {
    interface MacSignOptions {
      app: string;
      platform: string;
      optionsForFile?: (filePath: string) => Record<string, unknown>;
    }

    const macSign = requireFromTest(join(packageRoot, "scripts", "mac-sign.js")) as {
      default: (opts: MacSignOptions) => Promise<void>;
      sign: (opts: MacSignOptions) => Promise<void>;
      PLUGIN_HELPER_ENTITLEMENTS_PATH: string;
      createMacSigner: (deps?: {
        signAsync?: (opts: MacSignOptions) => Promise<void>;
        sleep?: (ms: number) => Promise<void>;
        maxAttempts?: number;
        baseDelayMs?: number;
      }) => (opts: MacSignOptions) => Promise<void>;
    };

    expect(macSign.default).toBe(macSign.sign);

    const appPath = "/tmp/release/mac-arm64/Paseo.app";
    const appPlist = join(packageRoot, "build", "entitlements.mac.plist");
    const inheritPlist = join(packageRoot, "build", "entitlements.mac.inherit.plist");
    const loginHelperPlist = join(packageRoot, "build", "entitlements.mac.login.plist");

    const received: MacSignOptions[] = [];
    const sleeps: number[] = [];
    const signMacApp = macSign.createMacSigner({
      signAsync: async (opts) => {
        received.push(opts);
        if (received.length < 3) {
          throw new Error("The timestamp service is not available.");
        }
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      maxAttempts: 4,
      baseDelayMs: 100,
    });

    await signMacApp({
      app: appPath,
      platform: "darwin",
      optionsForFile: (filePath) => {
        let entitlements = inheritPlist;
        if (filePath === appPath) {
          entitlements = appPlist;
        } else if (filePath.includes("Library/LoginItems")) {
          entitlements = loginHelperPlist;
        }
        return {
          entitlements,
          hardenedRuntime: true,
          timestamp: "http://timestamp.apple.com/ts01",
          additionalArguments: ["--strict"],
        };
      },
    });

    expect(received).toHaveLength(3);
    expect(sleeps).toEqual([100, 200]);

    const forwarded = received[0]!;
    const forFile = (relativePath: string) =>
      forwarded.optionsForFile!(relativePath ? posix.join(appPath, relativePath) : appPath);

    expect(forFile("")).toEqual({
      hardenedRuntime: true,
      timestamp: "http://timestamp.apple.com/ts01",
      additionalArguments: ["--strict"],
      entitlements: appPlist,
    });

    expect(forFile("Contents/Frameworks/Paseo Helper (Plugin).app")).toEqual({
      hardenedRuntime: true,
      timestamp: "http://timestamp.apple.com/ts01",
      additionalArguments: ["--strict"],
      entitlements: macSign.PLUGIN_HELPER_ENTITLEMENTS_PATH,
    });
    expect(
      forFile("Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)")
        .entitlements,
    ).toBe(macSign.PLUGIN_HELPER_ENTITLEMENTS_PATH);

    for (const libraryValidatedPath of [
      "Contents/Frameworks/Paseo Helper.app",
      "Contents/Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper",
      "Contents/Frameworks/Paseo Helper (GPU).app",
      "Contents/Frameworks/Paseo Helper (GPU).app/Contents/MacOS/Paseo Helper (GPU)",
      "Contents/Frameworks/Paseo Helper (Renderer).app",
      "Contents/Frameworks/Paseo Helper (Renderer).app/Contents/MacOS/Paseo Helper (Renderer)",
      "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt",
      "Contents/Resources/app.asar.unpacked/Paseo Helper (Plugin).app/Contents/MacOS/fake",
    ]) {
      expect(forFile(libraryValidatedPath).entitlements, libraryValidatedPath).toBe(inheritPlist);
    }

    expect(forFile("Contents/Library/LoginItems/Paseo Login Helper.app").entitlements).toBe(
      loginHelperPlist,
    );

    const masReceived: MacSignOptions[] = [];
    const masOpts: MacSignOptions = { app: appPath, platform: "mas" };
    await macSign.createMacSigner({
      signAsync: async (opts) => {
        masReceived.push(opts);
      },
    })(masOpts);
    expect(masReceived).toEqual([masOpts]);
  });

  it("verifies signed macOS entitlements and live ad-hoc addon dlopen behavior in packaged smoke", () => {
    const smoke = requireFromTest(join(packageRoot, "e2e", "packaged-app-smoke.js")) as {
      assertDarwinSigningAndLibraryValidation: (
        appPath: string,
        deps?: {
          platform?: NodeJS.Platform;
          arch?: string;
          log?: (message: string) => void;
          spawnSync?: (
            command: string,
            args: string[],
            options?: Record<string, unknown>,
          ) => { status: number | null; stdout: string; stderr: string };
        },
      ) => void;
    };

    const root = mkdtempSync(join(tmpdir(), "paseo-darwin-smoke-test-"));
    try {
      const appPath = join(root, "Paseo.app");
      const pluginHelperExe = join(
        appPath,
        "Contents",
        "Frameworks",
        "Paseo Helper (Plugin).app",
        "Contents",
        "MacOS",
        "Paseo Helper (Plugin)",
      );
      const genericHelperExe = join(
        appPath,
        "Contents",
        "Frameworks",
        "Paseo Helper.app",
        "Contents",
        "MacOS",
        "Paseo Helper",
      );
      const bundledAddon = join(
        appPath,
        "Contents",
        "Resources",
        "app.asar.unpacked",
        "node_modules",
        "@getpaseo",
        "server",
        "node_modules",
        "node-pty",
        "prebuilds",
        "darwin-arm64",
        "pty.node",
      );
      mkdirSync(dirname(pluginHelperExe), { recursive: true });
      mkdirSync(dirname(genericHelperExe), { recursive: true });
      mkdirSync(dirname(bundledAddon), { recursive: true });
      writeExecutable(pluginHelperExe, "#!/bin/sh\n");
      writeExecutable(genericHelperExe, "#!/bin/sh\n");
      writeFileSync(bundledAddon, "fake-mach-o");

      const entitlementsByPath = new Map<string, string>([
        [appPath, readFileSync(join(packageRoot, "build", "entitlements.mac.plist"), "utf8")],
        [
          join(appPath, "Contents", "Frameworks", "Paseo Helper.app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          join(appPath, "Contents", "Frameworks", "Paseo Helper (GPU).app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          join(appPath, "Contents", "Frameworks", "Paseo Helper (Renderer).app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.inherit.plist"), "utf8"),
        ],
        [
          join(appPath, "Contents", "Frameworks", "Paseo Helper (Plugin).app"),
          readFileSync(join(packageRoot, "build", "entitlements.mac.plugin.plist"), "utf8"),
        ],
      ]);

      const invocations: Array<{ command: string; args: string[] }> = [];
      const createFakeSpawn = (overrides?: {
        genericHelperResult?: { status: number; stdout: string; stderr: string };
        sipEnabled?: boolean;
        missingRuntimeFlagFor?: string;
        entitlementsOverride?: Map<string, string>;
      }) => {
        const map = overrides?.entitlementsOverride ?? entitlementsByPath;
        const sipStatusLine = `System Integrity Protection status: ${overrides?.sipEnabled === false ? "disabled" : "enabled"}.\n`;
        const genericHelperResult = overrides?.genericHelperResult ?? {
          status: 1,
          stdout: "",
          stderr:
            "Error: dlopen(pty.node): code signature not valid for use in process: mapping process and mapped file (non-platform) have different Team IDs",
        };
        return (command: string, args: string[]) => {
          invocations.push({ command, args });
          if (command === "codesign") {
            if (args[0] === "-d" && args[1] === "-v") {
              const flags =
                overrides?.missingRuntimeFlagFor === args[2]
                  ? "flags=0x0(none)"
                  : "flags=0x10000(runtime)";
              return { status: 0, stdout: "", stderr: `CodeDirectory v=20500 size=100 ${flags}\n` };
            }
            if (args[0] === "-d" && args[1] === "--entitlements") {
              return { status: 0, stdout: map.get(args[3]!) ?? "", stderr: "" };
            }
            if (args[0] === "--force") {
              return { status: 0, stdout: "", stderr: "" };
            }
          }
          if (command === "csrutil") {
            return { status: 0, stdout: sipStatusLine, stderr: "" };
          }
          if (command === pluginHelperExe) {
            return { status: 0, stdout: "fork,open,process,resize\n", stderr: "" };
          }
          if (command === genericHelperExe) {
            return genericHelperResult;
          }
          return { status: 1, stdout: "", stderr: `Unexpected command: ${command}` };
        };
      };

      const addonLoadedResult = { status: 0, stdout: "fork,open,process,resize\n", stderr: "" };

      smoke.assertDarwinSigningAndLibraryValidation(appPath, {
        platform: "darwin",
        arch: "arm64",
        log: () => {},
        spawnSync: createFakeSpawn(),
      });

      expect(
        invocations.some((call) => call.command === "codesign" && call.args[0] === "--force"),
      ).toBe(true);
      expect(invocations.some((call) => call.command === pluginHelperExe)).toBe(true);
      expect(invocations.some((call) => call.command === genericHelperExe)).toBe(true);

      // When SIP is enabled, generic Helper must reject the ad-hoc-signed addon.
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({
            genericHelperResult: addonLoadedResult,
            sipEnabled: true,
          }),
        }),
      ).toThrow(/Expected generic Helper to reject ad-hoc-signed addon/);

      // When host SIP is disabled (e.g. GitHub Actions macOS runners), the smoke still passes
      // after confirming Hardened Runtime flags, per-bundle entitlements, and Helper (Plugin) dlopen.
      const sipDisabledLogs: string[] = [];
      smoke.assertDarwinSigningAndLibraryValidation(appPath, {
        platform: "darwin",
        arch: "arm64",
        log: (message) => sipDisabledLogs.push(message),
        spawnSync: createFakeSpawn({
          genericHelperResult: addonLoadedResult,
          sipEnabled: false,
        }),
      });
      expect(sipDisabledLogs.some((line) => line.includes("host SIP is disabled"))).toBe(true);

      // Even when SIP is disabled, an unrelated non-zero generic Helper failure must still fail smoke.
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({
            genericHelperResult: { status: 134, stdout: "", stderr: "Abort trap: 6" },
            sipEnabled: false,
          }),
        }),
      ).toThrow(/Expected generic Helper to reject ad-hoc-signed addon/);

      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({
            missingRuntimeFlagFor: join(appPath, "Contents", "Frameworks", "Paseo Helper.app"),
          }),
        }),
      ).toThrow(/Expected Hardened Runtime flag on Paseo Helper\.app/);

      const badEntitlements = new Map(entitlementsByPath);
      badEntitlements.set(
        appPath,
        readFileSync(join(packageRoot, "build", "entitlements.mac.plugin.plist"), "utf8"),
      );
      expect(() =>
        smoke.assertDarwinSigningAndLibraryValidation(appPath, {
          platform: "darwin",
          arch: "arm64",
          log: () => {},
          spawnSync: createFakeSpawn({ entitlementsOverride: badEntitlements }),
        }),
      ).toThrow(/Unexpected macOS entitlements on Paseo\.app/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("installs the Linux helper as root-owned 4755 regardless of root's namespace access", () => {
  const config = readFileSync(join(packageRoot, "electron-builder.yml"), "utf8");
  expect(config).toContain("afterInstall: scripts/linux-sandbox/after-install.tpl");
  const installer = readFileSync(
    join(packageRoot, "scripts/linux-sandbox/after-install.tpl"),
    "utf8",
  );
  expect(installer).not.toContain("unshare");
  expect(installer).toContain("chown root:root '/opt/${sanitizedProductName}/chrome-sandbox'");
  expect(installer).toContain("chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox'");
  expect(installer).not.toContain("chmod 0755");
});

function extractNsisDefines(script: string): Map<string, string> {
  const defines = new Map<string, string>();
  const pattern = /^!define\s+(PASEO_PS_[A-Z0-9_]+)\s+"([^"]+)"$/gm;
  for (const match of script.matchAll(pattern)) {
    defines.set(match[1]!, match[2]!.replaceAll("$$", "$"));
  }
  return defines;
}

describe("Windows NSIS installer replacement guard", () => {
  const nsisConfigPath = join(packageRoot, "electron-builder.yml");
  const nsisIncludePath = join(packageRoot, "build", "installer.nsh");

  it("includes build/installer.nsh via nsis.include without replacing installer.nsi (preserving uninstaller signing)", () => {
    const config = readFileSync(nsisConfigPath, "utf8");
    const nsisBlock = config.slice(config.indexOf("\nnsis:"));

    expect(nsisBlock).toContain("include: build/installer.nsh");
    expect(nsisBlock).not.toMatch(/^\s*script:/m);
  });

  it("guards pre-uninstall process detection, UAC inner elevation, file locks, uninstaller removal, and post-extract verification", () => {
    const script = readFileSync(nsisIncludePath, "utf8");

    // Must cover both normal and elevated UAC inner instances before uninstallOldVersion runs.
    expect(script).toContain("!macro customInit");
    expect(script).toContain("UAC_IsInnerInstance");
    expect(script).toContain("!macro customCheckAppRunning");

    // Must guard new uninstallers against cross-volume Rename leaving Paseo.exe behind.
    expect(script).toContain("!macro customRemoveFiles");
    expect(script).toContain("un.atomicRMDir");
    expect(script).toContain("un.restoreFiles");

    // Must verify extracted executable version and resources before reporting success,
    // with a native zero-PowerShell GetDllVersion fallback and without deleting InstallLocation.
    expect(script).toContain("!macro customInstall");
    expect(script).toContain("GetDllVersion");
    const customInstallBlock = script.slice(script.indexOf("!macro customInstall"));
    expect(customInstallBlock).not.toContain("DeleteRegKey");

    // Locked-file failures must surface the actual locked file path ($R2), and post-install
    // [OK] failures must not tell the user to click Retry.
    expect(script).toContain("in use by another program:$\\r$\\n$\\r$\\n$R2");
    expect(customInstallBlock).not.toContain("$(appCannotBeClosed)");

    // Every failure/abort Quit must set a non-zero error level so silent/scripted callers never observe exit 0.
    const quitLines = script
      .split(/\r?\n/)
      .map((line, index) => ({ line: line.trim(), index }))
      .filter(({ line }) => line === "Quit");
    expect(quitLines.length).toBeGreaterThan(0);
    const lines = script.split(/\r?\n/);
    for (const { index } of quitLines) {
      const preceding = lines
        .slice(Math.max(0, index - 3), index)
        .map((line) => line.trim())
        .join("\n");
      expect(preceding, `Quit at line ${index + 1} must set non-zero error level`).toContain(
        "SetErrorLevel 2",
      );
    }

    // Paths must flow through Win32 environment variables, never interpolated directly into PS strings.
    expect(script).toContain("kernel32::SetEnvironmentVariableW");
    expect(script).not.toContain("StartsWith('$INSTDIR'");
    // Never widen process termination to image-name taskkill across unrelated installs.
    expect(script).not.toContain("taskkill /IM");
    expect(script).not.toContain("taskkill /F /IM");

    const defines = extractNsisDefines(script);
    expect([...defines.keys()].sort()).toEqual([
      "PASEO_PS_CHECK_REPLACEABLE",
      "PASEO_PS_FIND_PROCESSES",
      "PASEO_PS_STOP_PROCESSES",
      "PASEO_PS_VERIFY_INSTALLED",
    ]);

    for (const [name, psCommand] of defines) {
      // Every command must stay comfortably under NSIS's 1024-char default string limit
      // even after adding the full powershell.exe invocation prefix.
      expect(psCommand.length, `${name} exceeds safe NSIS command length`).toBeLessThan(750);
      // Avoid nested double-quote parsing ambiguities between NSIS and CreateProcess.
      expect(psCommand, `${name} should avoid embedded double quotes`).not.toContain('"');
      // Probe unavailability / unexpected errors must exit 30, never false-clean 10 or false-missing 22.
      expect(psCommand, `${name} must report unexpected errors with exit 30`).toContain("exit 30");
    }

    const findProcesses = defines.get("PASEO_PS_FIND_PROCESSES")!;
    // Wrap Get-CimInstance pipeline in @(...) so PowerShell 5.1 does not return scalar $null .Count for 1 process.
    expect(findProcesses).toContain("@(Get-CimInstance");
    // Enforce trailing backslash boundary so P:\Paseo never matches sibling P:\Paseo2.
    expect(findProcesses).toContain(".TrimEnd('\\')+'\\'");
    expect(findProcesses).toContain("OrdinalIgnoreCase");
    // Avoid Constrained Language Mode blockers like [IO.Path]::GetFullPath.
    expect(findProcesses).not.toContain("[IO.Path]");

    const stopProcesses = defines.get("PASEO_PS_STOP_PROCESSES")!;
    expect(stopProcesses).toContain("@(Get-CimInstance");
    expect(stopProcesses).toContain(".TrimEnd('\\')+'\\'");
    expect(stopProcesses).toContain("OrdinalIgnoreCase");
    expect(stopProcesses).not.toContain("[IO.Path]");
    // Always pass -Force so Stop-Process under -NonInteractive never throws a confirmation prompt
    // for processes owned by another user.
    expect(stopProcesses).toContain("Stop-Process -Id $_.ProcessId -Force -EA 0");

    // Native GetDllVersion fallback must skip prereleases (containing '-'), because numeric
    // PE fixed versions are lossy (resedit stamps 0.13.4-beta.1 as 0.13.0.1 vs setup 0.13.4.0),
    // and compare only major.minor.patch for stable builds.
    expect(customInstallBlock).toContain('${StrContains} $0 "-" "${VERSION}"');
    expect(customInstallBlock).toContain(
      "Skipping numeric PE version fallback for prerelease ${VERSION}.",
    );
    expect(customInstallBlock).not.toContain("${OrIf} $R1 != $R3");
    expect(customInstallBlock).toContain("IntOp $0 $R1 >> 16");
    expect(customInstallBlock).toContain("IntOp $1 $R3 >> 16");

    const checkReplaceable = defines.get("PASEO_PS_CHECK_REPLACEABLE")!;
    expect(checkReplaceable).toContain("LanguageMode -ne 'FullLanguage'");

    const verifyInstalled = defines.get("PASEO_PS_VERIFY_INSTALLED")!;
    expect(verifyInstalled).not.toContain("[Diagnostics.FileVersionInfo]");
    expect(verifyInstalled).not.toContain("[Console]::Write");
  });

  it("executes the exact NSIS PowerShell guards against real Windows processes, file locks, and Constrained Language Mode", async () => {
    if (process.platform !== "win32") return;

    const script = readFileSync(nsisIncludePath, "utf8");
    const defines = extractNsisDefines(script);
    const powershell = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );

    const runPs = (command: string, env: Record<string, string>, constrained = false) =>
      spawnSync(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          constrained
            ? `$ExecutionContext.SessionState.LanguageMode='ConstrainedLanguage';${command}`
            : command,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, ...env },
        },
      );

    const { spawn } = requireFromTest("node:child_process") as typeof import("node:child_process");

    const spawnUntilReady = (command: string, args: string[]) =>
      new Promise<ReturnType<typeof spawn>>((resolve, reject) => {
        const proc = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        proc.stdout?.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("READY")) resolve(proc);
        });
        proc.stderr?.on("data", (chunk: Buffer) => {
          err += chunk.toString("utf8");
        });
        proc.once("error", reject);
        proc.once("exit", (code) => {
          if (!out.includes("READY")) {
            reject(new Error(`Process exited (${String(code)}) before READY: ${err}`));
          }
        });
      });

    const waitForExit = (proc: ReturnType<typeof spawn>) =>
      proc.exitCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            proc.once("exit", () => resolve());
          });

    const root = mkdtempSync(join(tmpdir(), "paseo-nsis-guard-test-"));
    const installDir = join(root, "Paseo");
    const siblingDir = join(root, "Paseo2");
    mkdirSync(join(installDir, "resources"), { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    const appExe = join(installDir, "Paseo.exe");
    const siblingExe = join(siblingDir, "Paseo.exe");
    const asarFile = join(installDir, "resources", "app.asar");
    const dbFile = join(installDir, "locked.db");
    const readOnlyFile = join(installDir, "readonly.txt");

    copyFileSync(process.execPath, appExe);
    copyFileSync(process.execPath, siblingExe);
    writeFileSync(asarFile, "asar-placeholder");
    writeFileSync(dbFile, "db-placeholder");
    writeFileSync(readOnlyFile, "ro-placeholder");
    chmodSync(readOnlyFile, 0o444);

    let child: ReturnType<typeof spawn> | null = null;
    let siblingChild: ReturnType<typeof spawn> | null = null;
    let lockChild: ReturnType<typeof spawn> | null = null;
    let readLockChild: ReturnType<typeof spawn> | null = null;

    try {
      // Read the real FileVersion of appExe (copy of node.exe) to test exact version matching.
      const realFileVersion = runPs(
        `(Get-Item -LiteralPath $env:TARGET_EXE).VersionInfo.FileVersion`,
        {
          TARGET_EXE: appExe,
        },
      ).stdout.trim();
      expect(realFileVersion.length).toBeGreaterThan(0);

      // 1. Clean directory: 0 processes found (exit 10), all files replaceable (exit 10).
      expect(
        runPs(defines.get("PASEO_PS_FIND_PROCESSES")!, {
          PASEO_INSTDIR: installDir,
          PASEO_PID: String(process.pid),
        }).status,
      ).toBe(10);
      expect(
        runPs(defines.get("PASEO_PS_CHECK_REPLACEABLE")!, {
          PASEO_INSTDIR: installDir,
          PASEO_SKIP_FILE: "",
        }).status,
      ).toBe(10);

      // 2. Sibling directory process (Paseo2\Paseo.exe) must NOT be matched or stopped.
      siblingChild = await spawnUntilReady(siblingExe, [
        "-e",
        "console.log('READY'); setInterval(() => {}, 1000);",
      ]);
      expect(
        runPs(defines.get("PASEO_PS_FIND_PROCESSES")!, {
          PASEO_INSTDIR: installDir,
          PASEO_PID: String(process.pid),
        }).status,
      ).toBe(10);

      // 3. Single surviving process inside Paseo\ must be detected (exit 20) in BOTH FullLanguage and ConstrainedLanguage!
      child = await spawnUntilReady(appExe, [
        "-e",
        "console.log('READY'); setInterval(() => {}, 1000);",
      ]);
      expect(
        runPs(defines.get("PASEO_PS_FIND_PROCESSES")!, {
          PASEO_INSTDIR: installDir,
          PASEO_PID: String(process.pid),
        }).status,
      ).toBe(20);
      expect(
        runPs(
          defines.get("PASEO_PS_FIND_PROCESSES")!,
          {
            PASEO_INSTDIR: installDir,
            PASEO_PID: String(process.pid),
          },
          true,
        ).status,
      ).toBe(20);
      // And file replaceability probe must also detect the running executable (exit 21).
      expect(
        runPs(defines.get("PASEO_PS_CHECK_REPLACEABLE")!, {
          PASEO_INSTDIR: installDir,
          PASEO_SKIP_FILE: "",
        }).status,
      ).toBe(21);

      // 4. Scoped stop works even under ConstrainedLanguage, stopping Paseo\Paseo.exe while leaving Paseo2\Paseo.exe alive!
      const childExited = waitForExit(child);
      expect(
        runPs(
          defines.get("PASEO_PS_STOP_PROCESSES")!,
          {
            PASEO_INSTDIR: installDir,
            PASEO_PID: String(process.pid),
          },
          true,
        ).status,
      ).toBe(10);
      await childExited;
      expect(
        runPs(
          defines.get("PASEO_PS_FIND_PROCESSES")!,
          {
            PASEO_INSTDIR: installDir,
            PASEO_PID: String(process.pid),
          },
          true,
        ).status,
      ).toBe(10);
      expect(siblingChild.exitCode).toBeNull();

      // 5. Under ConstrainedLanguage, PASEO_PS_CHECK_REPLACEABLE reports probe unavailable (exit 30), NOT locked (21).
      expect(
        runPs(
          defines.get("PASEO_PS_CHECK_REPLACEABLE")!,
          {
            PASEO_INSTDIR: installDir,
            PASEO_SKIP_FILE: "",
          },
          true,
        ).status,
      ).toBe(30);

      // 6. External exclusive file lock (FileShare.None) blocks replaceability (exit 21) without killing the external process.
      lockChild = await spawnUntilReady(powershell, [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$fs = [IO.File]::Open('${dbFile.replaceAll("'", "''")}', 'Open', 'ReadWrite', 'None'); [Console]::WriteLine('READY'); Start-Sleep -Seconds 30; $fs.Dispose()`,
      ]);
      const lockedRes = runPs(defines.get("PASEO_PS_CHECK_REPLACEABLE")!, {
        PASEO_INSTDIR: installDir,
        PASEO_SKIP_FILE: "",
      });
      expect(lockedRes.status).toBe(21);
      expect(lockedRes.stdout.trim().toLowerCase()).toBe(dbFile.toLowerCase());
      expect(lockChild.exitCode).toBeNull();
      lockChild.kill();
      await waitForExit(lockChild);
      lockChild = null;

      // 7. External read-only lock without Delete share (FileShare.Read) also blocks replaceability (exit 21).
      readLockChild = await spawnUntilReady(powershell, [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$fs = [IO.File]::Open('${asarFile.replaceAll("'", "''")}', 'Open', 'Read', 'Read'); [Console]::WriteLine('READY'); Start-Sleep -Seconds 30; $fs.Dispose()`,
      ]);
      const readLockedRes = runPs(defines.get("PASEO_PS_CHECK_REPLACEABLE")!, {
        PASEO_INSTDIR: installDir,
        PASEO_SKIP_FILE: "",
      });
      expect(readLockedRes.status).toBe(21);
      expect(readLockedRes.stdout.trim().toLowerCase()).toBe(asarFile.toLowerCase());
      expect(readLockChild.exitCode).toBeNull();
      readLockChild.kill();
      await waitForExit(readLockChild);
      readLockChild = null;

      // 8. Once obstructions clear, the directory is immediately replaceable again (exit 10).
      expect(
        runPs(defines.get("PASEO_PS_CHECK_REPLACEABLE")!, {
          PASEO_INSTDIR: installDir,
          PASEO_SKIP_FILE: "",
        }).status,
      ).toBe(10);

      // 9. Post-extract version verification:
      //    - matches real FileVersion directly (exit 10) in both FullLanguage and ConstrainedLanguage
      //    - rejects version mismatch (exit 23) with actual version output in both modes
      //    - rejects missing resources (exit 22)
      expect(
        runPs(defines.get("PASEO_PS_VERIFY_INSTALLED")!, {
          PASEO_INSTDIR: installDir,
          PASEO_EXE: "Paseo.exe",
          PASEO_VER: realFileVersion,
          PASEO_SETUP_EXE: powershell,
        }).status,
      ).toBe(10);
      expect(
        runPs(
          defines.get("PASEO_PS_VERIFY_INSTALLED")!,
          {
            PASEO_INSTDIR: installDir,
            PASEO_EXE: "Paseo.exe",
            PASEO_VER: realFileVersion,
            PASEO_SETUP_EXE: powershell,
          },
          true,
        ).status,
      ).toBe(10);
      const mismatchRes = runPs(defines.get("PASEO_PS_VERIFY_INSTALLED")!, {
        PASEO_INSTDIR: installDir,
        PASEO_EXE: "Paseo.exe",
        PASEO_VER: "99.99.99",
        PASEO_SETUP_EXE: powershell,
      });
      expect(mismatchRes.status).toBe(23);
      expect(mismatchRes.stdout.trim()).toBe(realFileVersion);
      const clmMismatchRes = runPs(
        defines.get("PASEO_PS_VERIFY_INSTALLED")!,
        {
          PASEO_INSTDIR: installDir,
          PASEO_EXE: "Paseo.exe",
          PASEO_VER: "99.99.99",
          PASEO_SETUP_EXE: powershell,
        },
        true,
      );
      expect(clmMismatchRes.status).toBe(23);
      expect(clmMismatchRes.stdout.trim()).toBe(realFileVersion);

      rmSync(asarFile);
      expect(
        runPs(defines.get("PASEO_PS_VERIFY_INSTALLED")!, {
          PASEO_INSTDIR: installDir,
          PASEO_EXE: "Paseo.exe",
          PASEO_VER: realFileVersion,
          PASEO_SETUP_EXE: powershell,
        }).status,
      ).toBe(22);
    } finally {
      const exits: Promise<void>[] = [];
      for (const proc of [child, siblingChild, lockChild, readLockChild]) {
        if (proc && proc.exitCode === null) {
          exits.push(waitForExit(proc));
          proc.kill();
        }
      }
      await Promise.all(exits);
      try {
        chmodSync(readOnlyFile, 0o666);
      } catch {}
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);
});
