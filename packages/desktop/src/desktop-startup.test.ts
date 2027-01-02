import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { collectStaticImportGraph } from "../../../scripts/test-support/static-import-graph.mts";
import { getDesktopLaunchArgs } from "./desktop-launch-args";
import {
  classifyDesktopLaunch,
  classifySecondInstanceLaunch,
  runDesktopStartup,
} from "./desktop-startup";

const desktopSrcDir = path.dirname(fileURLToPath(import.meta.url));

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-launch-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("desktop startup", () => {
  it("reads no login shell env for CLI passthrough", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return true;
      }),
      startLoginShellEnv: vi.fn(() => calls.push("env")),
      acquireSingleInstance: () => {
        calls.push("lock");
        return true;
      },
      prestartManagedDaemon: vi.fn(async () => {
        calls.push("daemon");
      }),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["cli"]);
  });

  it("starts reading the login shell env before the daemon and window on normal GUI startup", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return false;
      }),
      startLoginShellEnv: vi.fn(() => calls.push("env")),
      acquireSingleInstance: () => {
        calls.push("lock");
        return true;
      },
      prestartManagedDaemon: vi.fn(async () => {
        calls.push("daemon");
      }),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["cli", "lock", "env", "daemon", "gui"]);
  });

  it("does not route open-project launches through CLI passthrough", async () => {
    const runCliPassthroughIfRequested = vi.fn(async () => true);
    const calls: string[] = [];

    await runDesktopStartup({
      hasPendingGuiLaunchRequest: true,
      runCliPassthroughIfRequested,
      startLoginShellEnv: vi.fn(() => calls.push("env")),
      acquireSingleInstance: () => {
        calls.push("lock");
        return true;
      },
      prestartManagedDaemon: vi.fn(async () => {
        calls.push("daemon");
      }),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(runCliPassthroughIfRequested).not.toHaveBeenCalled();
    expect(calls).toEqual(["lock", "env", "daemon", "gui"]);
  });

  it("opens the window without waiting for the daemon", async () => {
    let finishDaemonStart = () => {};
    let windowOpened = false;
    const daemonStarted = new Promise<void>((resolve) => {
      finishDaemonStart = resolve;
    });

    const startup = runDesktopStartup({
      hasPendingGuiLaunchRequest: true,
      runCliPassthroughIfRequested: async () => false,
      startLoginShellEnv: () => {},
      acquireSingleInstance: () => true,
      prestartManagedDaemon: () => daemonStarted,
      bootstrapGui: async () => {
        windowOpened = true;
      },
    });
    const openedBeforeDaemon = windowOpened;
    finishDaemonStart();
    await startup;

    expect(openedBeforeDaemon).toBe(true);
  });

  it("starts no login shell, daemon, or window when another instance holds the lock", async () => {
    const calls: string[] = [];

    await runDesktopStartup({
      hasPendingGuiLaunchRequest: true,
      runCliPassthroughIfRequested: vi.fn(async () => false),
      startLoginShellEnv: vi.fn(() => calls.push("env")),
      acquireSingleInstance: () => {
        calls.push("lock");
        return false;
      },
      prestartManagedDaemon: vi.fn(async () => {
        calls.push("daemon");
      }),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["lock"]);
  });

  it("main entry does not statically pull heavy updater, tunnel, protocol, or zod graphs", async () => {
    const repoRoot = path.resolve(desktopSrcDir, "../../..");
    const result = await build({
      absWorkingDir: repoRoot,
      entryPoints: { main: path.join(desktopSrcDir, "main.ts") },
      outdir: path.join(desktopSrcDir, "../.tmp-startup-boundary"),
      bundle: true,
      splitting: true,
      format: "esm",
      platform: "node",
      target: "node22",
      conditions: ["source"],
      write: false,
      metafile: true,
      external: ["electron", "bufferutil", "utf-8-validate"],
      logLevel: "silent",
    });
    const entryOutputKey = Object.keys(result.metafile.outputs).find((key) =>
      key.replaceAll("\\", "/").endsWith("/main.js"),
    );
    if (!entryOutputKey) throw new Error("main.js output missing");
    const graph = collectStaticImportGraph(result.metafile, entryOutputKey);
    const forbidden = [...graph.inputs, ...graph.externals]
      .map((entry) => entry.replaceAll("\\", "/"))
      .filter((input) =>
        /(?:^zod(?:\/|$)|node_modules\/zod\/|node_modules\/electron-updater\/|persisted-config\.[jt]s$|packages\/server\/(?:dist|src)\/server\/daemon-instance\.[jt]s$|daemon-control\.[jt]s$|@getpaseo\/server\/daemon-control|packages\/client\/|@getpaseo\/client\/|packages\/protocol\/.*\/messages\.[jt]s$|tunnel-transport\.[jt]s$)/.test(
          input,
        ),
      );
    expect(forbidden).toEqual([]);
  }, 30_000);
});

describe("classifyDesktopLaunch", () => {
  const packaged = (args: string[], cwd = tmpdir()) =>
    classifyDesktopLaunch({
      launchArgs: getDesktopLaunchArgs({ argv: ["/usr/bin/Paseo", ...args], isDefaultApp: false }),
      cwd,
    });

  it.each([
    ["on its own", (dir: string) => [dir]],
    [
      "after switches Electron adds",
      (dir: string) => ["--disable-gpu", "--use-gl=angle", "--enable-features=A,B", dir],
    ],
    ["after an unlisted Chromium switch", (dir: string) => ["--disable-dev-shm-usage", dir]],
    [
      "after an unlisted switch and --open-project",
      (dir: string) => ["--disable-dev-shm-usage", "--open-project", dir],
    ],
    [
      "after the display scale switch and --open-project",
      (dir: string) => ["--force-device-scale-factor=1.5", "--open-project", dir],
    ],
    ["before a launcher switch", (dir: string) => [dir, "--no-sandbox"]],
    [
      "before a launcher switch with --open-project",
      (dir: string) => ["--open-project", dir, "--no-sandbox"],
    ],
    ["dropped with a second folder", (dir: string) => [dir, tmpdir()]],
  ])("opens a folder %s", (_label, buildArgs) => {
    const project = createTempDir();

    expect(packaged(buildArgs(project))).toEqual({ kind: "open-project", resolvedPath: project });
  });

  it("opens the working directory for a dot", () => {
    const project = createTempDir();

    expect(packaged(["--no-sandbox", "."], project)).toEqual({
      kind: "open-project",
      resolvedPath: project,
    });
  });

  it("opens a project from the development app after switches around its entrypoint", () => {
    const project = createTempDir();
    const launchArgs = getDesktopLaunchArgs({
      argv: ["/usr/bin/electron", "--inspect=0", "/checkout/packages/desktop", "--foo", project],
      isDefaultApp: true,
    });

    expect(classifyDesktopLaunch({ launchArgs, cwd: tmpdir() })).toEqual({
      kind: "open-project",
      resolvedPath: project,
    });
  });

  it("navigates to a paseo:// link among launch switches", () => {
    expect(packaged(["--no-sandbox", "--foo", "paseo://h/server-1/agent/agent-2"])).toEqual({
      kind: "internal-link",
      target: { kind: "agent", serverId: "server-1", agentId: "agent-2" },
    });
  });

  it.each([
    ["daemon start --home <dir>", (dir: string) => ["daemon", "start", "--home", dir]],
    ["--home <dir> daemon start", (dir: string) => ["--home", dir, "daemon", "start"]],
    ["--home <dir>", (dir: string) => ["--home", dir]],
    ["<dir> daemon", (dir: string) => [dir, "daemon"]],
    [
      "workspace create with a link title",
      (dir: string) => ["workspace", "create", "--path", dir, "--title", "paseo://settings/about"],
    ],
    [
      "switch-like operands after --",
      () => ["terminal", "send-keys", "id", "--", "--disable-gpu", "Enter"],
    ],
  ])("hands %s to the CLI", (_label, buildArgs) => {
    const args = buildArgs(createTempDir());

    expect(packaged(["--no-sandbox", ...args])).toEqual({ kind: "cli", argv: args });
  });
});

describe("classifySecondInstanceLaunch", () => {
  it("prefers forwarded launchArgs over Chromium's reordered commandLine", () => {
    const project = createTempDir();

    expect(
      classifySecondInstanceLaunch({
        commandLine: ["Paseo.exe", "--allow-file-access-from-files", "paseo://settings/shortcuts"],
        workingDirectory: project,
        additionalData: { launchArgs: ["."] },
      }),
    ).toEqual({ kind: "open-project", resolvedPath: project });
  });

  it("falls back to commandLine for a legacy build opening a folder behind Chromium switches", () => {
    const project = createTempDir();

    expect(
      classifySecondInstanceLaunch({
        commandLine: [
          "C:\\Program Files\\Paseo\\Paseo.exe",
          "--allow-file-access-from-files",
          "--secure-schemes=paseo",
          "--user-data-dir=C:\\Users\\test\\AppData\\Roaming\\Paseo",
          project,
        ],
        workingDirectory: tmpdir(),
        additionalData: null,
      }),
    ).toEqual({ kind: "open-project", resolvedPath: project });
  });

  it("falls back to commandLine for a legacy build passing --open-project", () => {
    const project = createTempDir();

    expect(
      classifySecondInstanceLaunch({
        commandLine: [
          "C:\\Program Files\\Paseo\\Paseo.exe",
          "--allow-file-access-from-files",
          "--open-project",
          project,
          "extra",
        ],
        workingDirectory: tmpdir(),
        additionalData: null,
      }),
    ).toEqual({ kind: "open-project", resolvedPath: project });
  });

  it("falls back to commandLine for a legacy build opening a paseo:// deep link", () => {
    expect(
      classifySecondInstanceLaunch({
        commandLine: [
          "C:\\Program Files\\Paseo\\Paseo.exe",
          "--allow-file-access-from-files",
          "--original-process-start-time=12345",
          "paseo://settings/shortcuts",
        ],
        workingDirectory: tmpdir(),
        additionalData: null,
      }),
    ).toEqual({
      kind: "internal-link",
      target: { kind: "route", route: "/settings/shortcuts" },
    });
  });

  it("handles a legacy bare relaunch with only Chromium switches without crashing", () => {
    expect(
      classifySecondInstanceLaunch({
        commandLine: [
          "C:\\Program Files\\Paseo\\Paseo.exe",
          "--allow-file-access-from-files",
          "--original-process-start-time=12345",
        ],
        workingDirectory: tmpdir(),
        additionalData: null,
      }),
    ).toMatchObject({ kind: "cli" });

    expect(
      classifySecondInstanceLaunch({
        commandLine: ["C:\\Program Files\\Paseo\\Paseo.exe"],
        workingDirectory: tmpdir(),
        additionalData: {},
      }),
    ).toMatchObject({ kind: "cli" });
  });
});
