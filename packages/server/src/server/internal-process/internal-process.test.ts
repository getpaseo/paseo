import type { ChildProcess, ForkOptions } from "node:child_process";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { createExternalProcessEnv } from "../paseo-env.js";
import {
  buildInternalWorkerCommand,
  resolveExternalJsRuntimeCommand,
  shouldAutoStartScriptEntry,
  spawnInternalIpcWorker,
  tsLoaderExecArgv,
  type InternalWorkerRole,
} from "./index.js";

function makeTempDir(prefix: string): string {
  return createTempDirSync(prefix);
}

interface RecordedForkCall {
  readonly modulePath: string | URL;
  readonly args: readonly string[] | undefined;
  readonly options: ForkOptions | undefined;
}

function createForkRecorder(fakeChild: ChildProcess = { pid: 123 } as ChildProcess) {
  const calls: RecordedForkCall[] = [];
  const forkImpl = ((modulePath: string | URL, args?: readonly string[], options?: ForkOptions) => {
    calls.push({ modulePath, args, options });
    return fakeChild;
  }) as typeof import("node:child_process").fork;
  return { calls, forkImpl, fakeChild };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

const SOURCE_MODULE_URL = new URL("./internal/launch.ts", import.meta.url);
const BUILT_MODULE_URL = pathToFileURL(
  path.resolve("/opt/paseo/dist/server/server/internal-process/internal/launch.js"),
);
const PLAIN_NODE_RUNTIME = {
  execPath: "/usr/local/bin/node",
  env: { PATH: "/usr/local/bin:/usr/bin" },
  versions: { node: "22.20.5" },
  platform: "linux" as const,
};
const ELECTRON_RUNTIME = {
  execPath:
    "/Applications/Paseo.app/Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)",
  env: { PATH: "/usr/local/bin:/usr/bin", ELECTRON_RUN_AS_NODE: "1" },
  versions: { node: "22.20.5", electron: "44.0.0" },
  platform: "darwin" as const,
};

describe("tsLoaderExecArgv", () => {
  it("returns empty execArgv for built .js and .mjs entries", () => {
    expect(tsLoaderExecArgv("/opt/paseo/dist/worker.js", "strip-types")).toEqual([]);
    expect(tsLoaderExecArgv("/opt/paseo/dist/worker.mjs", "strip-types")).toEqual([]);
    expect(tsLoaderExecArgv("/opt/paseo/dist/worker.js", "tsx")).toEqual([]);
  });

  it("loads TypeScript modules importing sibling .ts files via .js specifiers under strip-types", () => {
    const dir = makeTempDir("paseo-internal-process-strip-types-");
    const helper = path.join(dir, "helper.ts");
    const entry = path.join(dir, "entry.ts");
    writeFileSync(helper, "export function greet(name: string): string { return `hi ${name}`; }\n");
    writeFileSync(entry, 'import { greet } from "./helper.js";\nconsole.log(greet("paseo"));\n');

    const result = spawnSync(process.execPath, [...tsLoaderExecArgv(entry, "strip-types"), entry], {
      cwd: makeTempDir("paseo-unrelated-cwd-"),
      encoding: "utf8",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("hi paseo");
  });

  it("resolves tsx as an absolute file URL so children can boot from directories without node_modules", () => {
    const args = tsLoaderExecArgv("/tmp/supervisor-entrypoint.ts", "tsx");
    expect(args).toHaveLength(2);
    expect(args[0]).toBe("--import");
    expect(args[1]).toMatch(/^file:\/\//);
  });
});

describe("buildInternalWorkerCommand", () => {
  const stripTypesRoles: InternalWorkerRole[] = [
    "plugin-process",
    "compiler-worker",
    "speech-worker",
    "terminal-worker",
  ];

  it.each(stripTypesRoles)("resolves dev .ts entry and strip-types loader for role %s", (role) => {
    const command = buildInternalWorkerCommand({
      role,
      args: ["--flag"],
      runtime: { ...PLAIN_NODE_RUNTIME, moduleUrl: SOURCE_MODULE_URL },
    });

    expect(command.command).toBe(PLAIN_NODE_RUNTIME.execPath);
    expect(command.args[0]).toBe("--experimental-strip-types");
    expect(command.args[1]).toBe("--import");
    expect(command.args[2]).toContain("ts-extension-loader.mjs");
    expect(command.args[3]).toMatch(/\.ts$/);
    expect(command.args[4]).toBe("--flag");
  });

  it("resolves dev .ts entry and tsx loader for daemon-worker with prepended extraExecArgv", () => {
    const command = buildInternalWorkerCommand({
      role: "daemon-worker",
      args: ["--no-relay"],
      extraExecArgv: ["--inspect", "--max-old-space-size=3072"],
      runtime: { ...PLAIN_NODE_RUNTIME, moduleUrl: SOURCE_MODULE_URL },
    });

    expect(command.command).toBe(PLAIN_NODE_RUNTIME.execPath);
    expect(command.args.slice(0, 3)).toEqual([
      "--inspect",
      "--max-old-space-size=3072",
      "--import",
    ]);
    expect(command.args[3]).toMatch(/^file:\/\//);
    expect(command.args[4]).toBe(fileURLToPath(new URL("../daemon-worker.ts", import.meta.url)));
    expect(command.args[5]).toBe("--no-relay");
  });

  it.each([
    ["plugin-process", "plugins/plugin-process.js"],
    ["compiler-worker", "plugins/compiler-worker.js"],
    ["speech-worker", "speech/providers/local/worker-process.js"],
    ["terminal-worker", "terminal/terminal-worker-process.js"],
    ["daemon-worker", "server/daemon-worker.js"],
  ] as const)(
    "resolves built .js entry with no TS loader flags for role %s",
    (role, expectedSuffix) => {
      const command = buildInternalWorkerCommand({
        role,
        args: ["--arg"],
        runtime: { ...PLAIN_NODE_RUNTIME, moduleUrl: BUILT_MODULE_URL },
      });

      expect(command.args).toHaveLength(2);
      expect(command.args[0]!.replace(/\\/g, "/")).toMatch(new RegExp(`${expectedSuffix}$`));
      expect(command.args[1]).toBe("--arg");
    },
  );

  it("derives role loader flags alongside extraExecArgv for both staged .mjs bundles and dev .ts entries", () => {
    const staged = buildInternalWorkerCommand({
      role: "terminal-worker",
      scriptPath: "/home/alice/.paseo/terminal-worker/1.0.0-abc/terminal-worker.mjs",
      extraExecArgv: ["--require", "/tmp/gate.cjs"],
      args: ["--launch", "--record-id", "rec-1"],
      runtime: PLAIN_NODE_RUNTIME,
    });

    expect(staged.args).toEqual([
      "--require",
      "/tmp/gate.cjs",
      "/home/alice/.paseo/terminal-worker/1.0.0-abc/terminal-worker.mjs",
      "--launch",
      "--record-id",
      "rec-1",
    ]);

    const dev = buildInternalWorkerCommand({
      role: "terminal-worker",
      scriptPath: "/repo/packages/server/src/terminal/terminal-worker-process.ts",
      extraExecArgv: ["--require", "/tmp/gate.cjs"],
      args: ["--launch"],
      runtime: PLAIN_NODE_RUNTIME,
    });

    expect(dev.args.slice(0, 4)).toEqual([
      "--require",
      "/tmp/gate.cjs",
      "--experimental-strip-types",
      "--import",
    ]);
    expect(dev.args[4]).toContain("ts-extension-loader.mjs");
    expect(dev.args.slice(5)).toEqual([
      "/repo/packages/server/src/terminal/terminal-worker-process.ts",
      "--launch",
    ]);
  });

  it("isolates terminal-worker env, omits ELECTRON_RUN_AS_NODE on plain Node, and preserves custom base env only", () => {
    vi.stubEnv("PASEO_TEST_DAEMON_ONLY", "from-daemon");
    const command = buildInternalWorkerCommand({
      role: "terminal-worker",
      env: {
        CUSTOM: "value",
        REMOVED: undefined,
        PASEO_NODE_ENV: "production",
        PASEO_DESKTOP_MANAGED: "1",
        PASEO_SUPERVISED: "1",
        ELECTRON_NO_ATTACH_CONSOLE: "1",
        ESBUILD_BINARY_PATH: "/app.asar.unpacked/esbuild",
      },
      runtime: PLAIN_NODE_RUNTIME,
    });

    expect(command.env.CUSTOM).toBe("value");
    expect(command.env.REMOVED).toBeUndefined();
    expect(command.env.PASEO_TEST_DAEMON_ONLY).toBeUndefined();
    expect(command.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(command.env.PASEO_NODE_ENV).toBeUndefined();
    expect(command.env.PASEO_DESKTOP_MANAGED).toBeUndefined();
    expect(command.env.PASEO_SUPERVISED).toBeUndefined();
    expect(command.env.ELECTRON_NO_ATTACH_CONSOLE).toBeUndefined();
    expect(command.env.ESBUILD_BINARY_PATH).toBeUndefined();
  });

  it("injects ELECTRON_RUN_AS_NODE=1 for isolated terminal-worker when running under Electron", () => {
    const command = buildInternalWorkerCommand({
      role: "terminal-worker",
      env: {
        CUSTOM: "value",
        PASEO_NODE_ENV: "production",
        PASEO_DESKTOP_MANAGED: "1",
      },
      runtime: ELECTRON_RUNTIME,
    });

    expect(command.command).toBe(ELECTRON_RUNTIME.execPath);
    expect(command.env.CUSTOM).toBe("value");
    expect(command.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(command.env.PASEO_NODE_ENV).toBeUndefined();
    expect(command.env.PASEO_DESKTOP_MANAGED).toBeUndefined();
  });

  it.runIf(process.platform === "linux")(
    "strips Linux AppImage runtime vars from isolated terminal-worker env",
    () => {
      const appDir = "/tmp/.mount_Paseo-terminal";
      const command = buildInternalWorkerCommand({
        role: "terminal-worker",
        env: {
          APPIMAGE: "/home/user/app/Paseo-x86_64.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/user/app/Paseo-x86_64.AppImage",
          OWD: "/home/user",
          PATH: `${appDir}:/usr/bin`,
        },
        runtime: PLAIN_NODE_RUNTIME,
      });

      expect("APPIMAGE" in command.env).toBe(false);
      expect("APPDIR" in command.env).toBe(false);
      expect("ARGV0" in command.env).toBe(false);
      expect("OWD" in command.env).toBe(false);
      expect(command.env.PATH).toBe("/usr/bin");
    },
  );

  it("preserves internal runtime control vars for non-isolated roles", () => {
    const command = buildInternalWorkerCommand({
      role: "plugin-process",
      env: {
        PASEO_NODE_ENV: "production",
        PASEO_DESKTOP_MANAGED: "1",
        ELECTRON_RUN_AS_NODE: "1",
      },
      runtime: ELECTRON_RUNTIME,
    });

    expect(command.env).toMatchObject({
      PASEO_NODE_ENV: "production",
      PASEO_DESKTOP_MANAGED: "1",
      ELECTRON_RUN_AS_NODE: "1",
    });
  });
});

describe("spawnInternalIpcWorker", () => {
  it("forks plugin-process with advanced serialization, windowsHide, and strip-types in dev", () => {
    const { calls, forkImpl, fakeChild } = createForkRecorder();

    const child = spawnInternalIpcWorker({
      role: "plugin-process",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      runtime: { ...PLAIN_NODE_RUNTIME, moduleUrl: SOURCE_MODULE_URL },
      forkImpl,
    });

    expect(child).toBe(fakeChild);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.modulePath).toBe(
      fileURLToPath(new URL("../plugins/plugin-process.ts", import.meta.url)),
    );
    expect(calls[0]!.args).toEqual([]);
    expect(calls[0]!.options).toMatchObject({
      serialization: "advanced",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    expect(calls[0]!.options?.execArgv?.[0]).toBe("--experimental-strip-types");
    expect(calls[0]!.options?.cwd).toBeUndefined();
    expect(calls[0]!.options?.env).toBeUndefined();
  });

  it.each([
    {
      name: "relocates plugin-process out of dirname(process.execPath) to its parent directory on Windows",
      runtime: {
        platform: "win32" as const,
        execPath: "C:\\Users\\alice\\AppData\\Local\\Programs\\Paseo\\Paseo.exe",
        cwd: "C:\\Users\\alice\\AppData\\Local\\Programs\\Paseo",
        tmpdir: "C:\\Users\\alice\\AppData\\Local\\Temp",
        homedir: "C:\\Users\\alice",
        moduleUrl: BUILT_MODULE_URL,
      },
      expectedCwd: "C:\\Users\\alice\\AppData\\Local\\Programs",
    },
    {
      name: "preserves current cwd on Windows when already outside dirname(process.execPath)",
      runtime: {
        platform: "win32" as const,
        execPath: "C:\\Users\\alice\\AppData\\Local\\Programs\\Paseo\\Paseo.exe",
        cwd: "C:\\Users\\alice\\.paseo",
        tmpdir: "C:\\Users\\alice\\AppData\\Local\\Temp",
        homedir: "C:\\Users\\alice",
        moduleUrl: BUILT_MODULE_URL,
      },
      expectedCwd: "C:\\Users\\alice\\.paseo",
    },
    {
      name: "handles trailing slash and case differences when cwd matches dirname(process.execPath) on Windows",
      runtime: {
        platform: "win32" as const,
        execPath: "C:\\Temp\\Paseo.exe",
        cwd: "c:\\temp\\",
        tmpdir: "c:\\temp\\",
        homedir: "C:\\Users\\alice",
        moduleUrl: BUILT_MODULE_URL,
      },
      expectedCwd: "C:\\",
    },
    {
      name: "falls back to homedir when execPath sits directly at a Windows drive root",
      runtime: {
        platform: "win32" as const,
        execPath: "C:\\Paseo.exe",
        cwd: "c:\\",
        homedir: "C:\\Users\\alice",
        tmpdir: "C:\\Temp",
        moduleUrl: BUILT_MODULE_URL,
      },
      expectedCwd: "C:\\Users\\alice",
    },
    {
      name: "falls back to tmpdir when execPath and homedir both match the drive root on Windows",
      runtime: {
        platform: "win32" as const,
        execPath: "C:\\Paseo.exe",
        cwd: "C:\\",
        homedir: "C:\\",
        tmpdir: "C:\\Temp",
        moduleUrl: BUILT_MODULE_URL,
      },
      expectedCwd: "C:\\Temp",
    },
  ])("$name", ({ runtime, expectedCwd }) => {
    const { calls, forkImpl } = createForkRecorder();

    spawnInternalIpcWorker({
      role: "plugin-process",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      forkImpl,
      runtime,
    });

    expect(calls[0]?.options?.cwd).toBe(expectedCwd);
  });

  it("honors an explicit caller cwd for plugin-process on Windows and leaves cwd unset for other roles", () => {
    const { calls, forkImpl } = createForkRecorder();

    const winRuntime = {
      platform: "win32" as const,
      execPath: "C:\\Program Files\\Paseo\\Paseo.exe",
      cwd: "C:\\Program Files\\Paseo",
      tmpdir: "C:\\Temp",
      homedir: "C:\\Users\\alice",
      moduleUrl: BUILT_MODULE_URL,
    };

    spawnInternalIpcWorker({
      role: "plugin-process",
      cwd: "D:\\work",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      forkImpl,
      runtime: winRuntime,
    });
    spawnInternalIpcWorker({
      role: "compiler-worker",
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      forkImpl,
      runtime: winRuntime,
    });

    expect(calls[0]?.options?.cwd).toBe("D:\\work");
    expect(calls[1]?.options?.cwd).toBeUndefined();
  });

  it.runIf(process.platform === "win32")(
    "resolves bare paseo command via PATH rather than a decoy executable in dirname(process.execPath) or a junction to it on Windows",
    () => {
      const root = makeTempDir("paseo-win-plugin-cwd-");
      const installDir = path.join(root, "install");
      const junctionDir = path.join(root, "install-junction");
      const pathDir = path.join(root, "path-bin");
      mkdirSync(installDir, { recursive: true });
      mkdirSync(pathDir, { recursive: true });
      symlinkSync(installDir, junctionDir, "junction");

      writeFileSync(path.join(installDir, "paseo.cmd"), "@echo decoy-install-dir\r\n");
      writeFileSync(path.join(pathDir, "paseo.cmd"), "@echo cli-from-path\r\n");

      const probeScript = path.join(root, "probe-worker.mjs");
      writeFileSync(
        probeScript,
        `
        import { execFileSync } from "node:child_process";
        const env = { ...process.env };
        for (const key of Object.keys(env)) {
          if (key.toLowerCase() === "nodefaultcurrentdirectoryinexepath") delete env[key];
        }
        const output = execFileSync("cmd.exe", ["/c", "paseo", "--version"], { encoding: "utf8", env }).trim();
        process.send?.({ cwd: process.cwd(), output });
        `,
      );

      // Run the launcher itself inside installDir (and inside a junction to installDir) so the
      // child actually inherits that directory unless relocated.
      const launcherScript = path.join(root, "launcher.ts");
      const indexUrl = new URL("./index.ts", import.meta.url).href;
      writeFileSync(
        launcherScript,
        `
        import { fork } from "node:child_process";
        import path from "node:path";
        import { spawnInternalIpcWorker } from ${JSON.stringify(indexUrl)};

        function waitMessage(child: ReturnType<typeof fork>) {
          return new Promise((resolve, reject) => {
            child.once("message", resolve);
            child.once("error", reject);
            child.once("exit", (code) => {
              if (code !== 0) reject(new Error("probe worker exited with code " + String(code)));
            });
          });
        }

        const probeScript = ${JSON.stringify(probeScript)};
        const installDir = ${JSON.stringify(installDir)};
        const baseline = await waitMessage(
          fork(probeScript, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] }),
        );
        const relocated = await waitMessage(
          spawnInternalIpcWorker({
            role: "plugin-process",
            scriptPath: probeScript,
            stdio: ["ignore", "pipe", "pipe", "ipc"],
            runtime: { execPath: path.join(installDir, "Paseo.exe") },
          }),
        );
        console.log(JSON.stringify({ baseline, relocated }));
        `,
      );

      for (const launchCwd of [installDir, junctionDir]) {
        const result = spawnSync(
          process.execPath,
          [...tsLoaderExecArgv(launcherScript, "strip-types"), launcherScript],
          {
            cwd: launchCwd,
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${pathDir}${path.delimiter}${process.env.PATH ?? ""}`,
            },
          },
        );

        expect(result.status, result.stderr).toBe(0);
        const parsed = JSON.parse(result.stdout.trim()) as {
          baseline: { cwd: string; output: string };
          relocated: { cwd: string; output: string };
        };
        expect(parsed.baseline.cwd.toLowerCase()).toBe(launchCwd.toLowerCase());
        expect(parsed.baseline.output).toBe("decoy-install-dir");
        expect(parsed.relocated.cwd.toLowerCase()).not.toBe(launchCwd.toLowerCase());
        expect(parsed.relocated.cwd.toLowerCase()).not.toBe(installDir.toLowerCase());
        expect(parsed.relocated.output).toBe("cli-from-path");
      }
    },
  );
});

describe("resolveExternalJsRuntimeCommand", () => {
  it("substitutes process.execPath for node and bun with external envMode on plain Node", () => {
    const env = createExternalProcessEnv({ PATH: "/usr/bin", CUSTOM: "yes" });

    for (const requestedCommand of ["node", "bun"]) {
      const resolved = resolveExternalJsRuntimeCommand({
        requestedCommand,
        args: ["cli.js", "--print"],
        env,
        runtime: PLAIN_NODE_RUNTIME,
      });

      expect(resolved.command).toBe(PLAIN_NODE_RUNTIME.execPath);
      expect(resolved.args).toEqual(["cli.js", "--print"]);
      expect(resolved.envMode).toBe("external");
      expect(resolved.env.CUSTOM).toBe("yes");
      expect(resolved.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    }
  });

  it("injects ELECTRON_RUN_AS_NODE=1 and returns internal envMode when running under Electron without mutating input env", () => {
    const inputEnv = createExternalProcessEnv({ PATH: "/usr/bin", CUSTOM: "yes" });

    const viaVersions = resolveExternalJsRuntimeCommand({
      requestedCommand: "node",
      args: ["cli.js"],
      env: inputEnv,
      runtime: {
        execPath: "/Applications/Paseo.app/Contents/MacOS/Paseo",
        env: {},
        versions: { node: "22.20.5", electron: "44.0.0" },
      },
    });
    expect(viaVersions.envMode).toBe("internal");
    expect(viaVersions.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(inputEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();

    const viaHostEnv = resolveExternalJsRuntimeCommand({
      requestedCommand: "bun",
      args: ["cli.js"],
      env: inputEnv,
      runtime: {
        execPath: "/Applications/Paseo.app/Contents/MacOS/Paseo",
        env: { ELECTRON_RUN_AS_NODE: "1" },
        versions: { node: "22.20.5" },
      },
    });
    expect(viaHostEnv.envMode).toBe("internal");
    expect(viaHostEnv.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("passes native binary commands through unchanged with external envMode", () => {
    const inputEnv = createExternalProcessEnv({ PATH: "/usr/bin" });
    const resolved = resolveExternalJsRuntimeCommand({
      requestedCommand: "/usr/local/bin/claude",
      args: ["--output-format", "stream-json"],
      env: inputEnv,
      runtime: ELECTRON_RUNTIME,
    });

    expect(resolved.command).toBe("/usr/local/bin/claude");
    expect(resolved.args).toEqual(["--output-format", "stream-json"]);
    expect(resolved.envMode).toBe("external");
    expect(resolved.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });
});

describe("shouldAutoStartScriptEntry", () => {
  it("matches exact and relative POSIX script paths", () => {
    const entry = "/opt/paseo/dist/server/server/plugins/plugin-process.js";
    const entryUrl = pathToFileURL(entry).href;

    expect(
      shouldAutoStartScriptEntry(entryUrl, {
        argv: ["node", entry],
        platform: "linux",
      }),
    ).toBe(true);
    expect(
      shouldAutoStartScriptEntry(new URL(entryUrl), {
        argv: ["node", "/opt/paseo/dist/server/server/plugins/../plugins/plugin-process.js"],
        platform: "linux",
      }),
    ).toBe(true);
    expect(
      shouldAutoStartScriptEntry(entryUrl, {
        argv: ["node", "/opt/paseo/dist/server/server/plugins/compiler-worker.js"],
        platform: "linux",
      }),
    ).toBe(false);
  });

  it("matches Windows paths case-insensitively", () => {
    expect(
      shouldAutoStartScriptEntry("file:///C:/Users/Alice/app/plugin-process.js", {
        argv: ["node.exe", "c:\\users\\alice\\app\\plugin-process.js"],
        platform: "win32",
      }),
    ).toBe(true);
    expect(
      shouldAutoStartScriptEntry("file:///C:/Users/Alice/app/plugin-process.js", {
        argv: ["node.exe", "C:\\Users\\Alice\\app\\other.js"],
        platform: "win32",
      }),
    ).toBe(false);
  });

  it("returns true when a real Node child is launched through a symlinked parent directory", () => {
    const root = makeTempDir("paseo-symlink-entry-");
    const realDir = path.join(root, "real-home");
    const linkDir = path.join(root, "link-home");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    const entryPath = path.join(realDir, "worker.ts");
    const symlinkedEntryPath = path.join(linkDir, "worker.ts");
    const indexUrl = new URL("./index.ts", import.meta.url).href;
    writeFileSync(
      entryPath,
      `import { shouldAutoStartScriptEntry } from ${JSON.stringify(indexUrl)};\nconsole.log(String(shouldAutoStartScriptEntry(import.meta.url)));\n`,
    );

    const direct = spawnSync(
      process.execPath,
      [...tsLoaderExecArgv(entryPath, "strip-types"), entryPath],
      { encoding: "utf8" },
    );
    expect(direct.status, direct.stderr).toBe(0);
    expect(direct.stdout.trim()).toBe("true");

    const viaSymlink = spawnSync(
      process.execPath,
      [...tsLoaderExecArgv(symlinkedEntryPath, "strip-types"), symlinkedEntryPath],
      { encoding: "utf8" },
    );
    expect(viaSymlink.status, viaSymlink.stderr).toBe(0);
    expect(viaSymlink.stdout.trim()).toBe("true");
  });

  it("returns false when argv[1] is absent or moduleUrl is not a file URL", () => {
    expect(shouldAutoStartScriptEntry(import.meta.url, { argv: ["node"], platform: "linux" })).toBe(
      false,
    );
    expect(
      shouldAutoStartScriptEntry("data:text/javascript,export {}", {
        argv: ["node", "/tmp/entry.js"],
        platform: "linux",
      }),
    ).toBe(false);
  });
});
