import type { ChildProcess, ForkOptions } from "node:child_process";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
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

  it("supports explicit scriptPath and execArgv overrides for copied terminal-worker bundles", () => {
    const command = buildInternalWorkerCommand({
      role: "terminal-worker",
      scriptPath: "/home/alice/.paseo/terminal-worker/1.0.0-abc/terminal-worker.mjs",
      execArgv: ["--require", "/tmp/gate.cjs"],
      args: ["--launch", "--record-id", "rec-1"],
      runtime: PLAIN_NODE_RUNTIME,
    });

    expect(command.args).toEqual([
      "--require",
      "/tmp/gate.cjs",
      "/home/alice/.paseo/terminal-worker/1.0.0-abc/terminal-worker.mjs",
      "--launch",
      "--record-id",
      "rec-1",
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
    const calls: Array<{
      modulePath: string | URL;
      args: readonly string[] | undefined;
      options: ForkOptions | undefined;
    }> = [];
    const fakeChild = { pid: 123 } as ChildProcess;

    const child = spawnInternalIpcWorker({
      role: "plugin-process",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      runtime: { ...PLAIN_NODE_RUNTIME, moduleUrl: SOURCE_MODULE_URL },
      forkImpl: ((modulePath: string | URL, args?: readonly string[], options?: ForkOptions) => {
        calls.push({ modulePath, args, options });
        return fakeChild;
      }) as typeof import("node:child_process").fork,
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

  it("sets an explicit safe cwd outside dirname(process.execPath) for plugin-process on Windows", () => {
    const observed: Array<ForkOptions | undefined> = [];
    const forkImpl = ((
      _modulePath: string | URL,
      _args?: readonly string[],
      options?: ForkOptions,
    ) => {
      observed.push(options);
      return {} as ChildProcess;
    }) as typeof import("node:child_process").fork;

    spawnInternalIpcWorker({
      role: "plugin-process",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      forkImpl,
      runtime: {
        platform: "win32",
        execPath: "C:\\Users\\alice\\AppData\\Local\\Programs\\Paseo\\Paseo.exe",
        tmpdir: "C:\\Users\\alice\\AppData\\Local\\Temp",
        homedir: "C:\\Users\\alice",
        moduleUrl: BUILT_MODULE_URL,
      },
    });

    expect(observed[0]?.cwd).toBe("C:\\Users\\alice\\AppData\\Local\\Temp");
    expect(String(observed[0]?.cwd).toLowerCase()).not.toBe(
      "c:\\users\\alice\\appdata\\local\\programs\\paseo",
    );
  });

  it("falls back to homedir when tmpdir equals dirname(process.execPath) on Windows", () => {
    const observed: Array<ForkOptions | undefined> = [];
    const forkImpl = ((
      _modulePath: string | URL,
      _args?: readonly string[],
      options?: ForkOptions,
    ) => {
      observed.push(options);
      return {} as ChildProcess;
    }) as typeof import("node:child_process").fork;

    spawnInternalIpcWorker({
      role: "plugin-process",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      forkImpl,
      runtime: {
        platform: "win32",
        execPath: "C:\\Temp\\Paseo.exe",
        tmpdir: "c:\\temp\\",
        homedir: "C:\\Users\\alice",
        moduleUrl: BUILT_MODULE_URL,
      },
    });

    expect(observed[0]?.cwd).toBe("C:\\Users\\alice");
  });

  it("falls back to parent directory when both tmpdir and homedir equal dirname(process.execPath) on Windows", () => {
    const observed: Array<ForkOptions | undefined> = [];
    const forkImpl = ((
      _modulePath: string | URL,
      _args?: readonly string[],
      options?: ForkOptions,
    ) => {
      observed.push(options);
      return {} as ChildProcess;
    }) as typeof import("node:child_process").fork;

    spawnInternalIpcWorker({
      role: "plugin-process",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      forkImpl,
      runtime: {
        platform: "win32",
        execPath: "C:\\Users\\alice\\Paseo.exe",
        tmpdir: "C:\\Users\\alice",
        homedir: "C:\\Users\\alice",
        moduleUrl: BUILT_MODULE_URL,
      },
    });

    expect(observed[0]?.cwd).toBe("C:\\Users");
  });

  it("honors an explicit caller cwd for plugin-process on Windows and leaves cwd unset for other roles", () => {
    const observed: Array<ForkOptions | undefined> = [];
    const forkImpl = ((
      _modulePath: string | URL,
      _args?: readonly string[],
      options?: ForkOptions,
    ) => {
      observed.push(options);
      return {} as ChildProcess;
    }) as typeof import("node:child_process").fork;

    const winRuntime = {
      platform: "win32" as const,
      execPath: "C:\\Program Files\\Paseo\\Paseo.exe",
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

    expect(observed[0]?.cwd).toBe("D:\\work");
    expect(observed[1]?.cwd).toBeUndefined();
  });
});

describe("resolveExternalJsRuntimeCommand", () => {
  it("substitutes process.execPath for node and bun without injecting ELECTRON_RUN_AS_NODE on plain Node", () => {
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
      expect(resolved.usesSelfRuntime).toBe(true);
      expect(resolved.env.CUSTOM).toBe("yes");
      expect(resolved.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    }
  });

  it("injects ELECTRON_RUN_AS_NODE=1 when running under Electron (via versions.electron or host env) without mutating input env", () => {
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
    expect(viaVersions.usesSelfRuntime).toBe(true);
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
    expect(viaHostEnv.usesSelfRuntime).toBe(true);
    expect(viaHostEnv.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("passes native binary commands through unchanged with usesSelfRuntime false", () => {
    const inputEnv = createExternalProcessEnv({ PATH: "/usr/bin" });
    const resolved = resolveExternalJsRuntimeCommand({
      requestedCommand: "/usr/local/bin/claude",
      args: ["--output-format", "stream-json"],
      env: inputEnv,
      runtime: ELECTRON_RUNTIME,
    });

    expect(resolved.command).toBe("/usr/local/bin/claude");
    expect(resolved.args).toEqual(["--output-format", "stream-json"]);
    expect(resolved.usesSelfRuntime).toBe(false);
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
