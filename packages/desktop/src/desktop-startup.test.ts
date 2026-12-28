import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { collectStaticImportGraph } from "../../../scripts/test-support/static-import-graph.mts";
import { runDesktopStartup } from "./desktop-startup";

const desktopSrcDir = path.dirname(fileURLToPath(import.meta.url));

describe("desktop startup", () => {
  it("runs CLI passthrough before GUI login-shell env inheritance", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return true;
      }),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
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

  it("keeps login-shell env inheritance on normal GUI startup", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return false;
      }),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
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

    expect(calls).toEqual(["cli", "env", "lock", "daemon", "gui"]);
  });

  it("does not route open-project launches through CLI passthrough", async () => {
    const runCliPassthroughIfRequested = vi.fn(async () => true);
    const calls: string[] = [];

    await runDesktopStartup({
      hasPendingGuiLaunchRequest: true,
      runCliPassthroughIfRequested,
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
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
    expect(calls).toEqual(["env", "lock", "daemon", "gui"]);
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
      inheritLoginShellEnv: () => {},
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

  it("starts neither a daemon nor a window when another instance holds the lock", async () => {
    const calls: string[] = [];

    await runDesktopStartup({
      hasPendingGuiLaunchRequest: true,
      runCliPassthroughIfRequested: vi.fn(async () => false),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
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

    expect(calls).toEqual(["env", "lock"]);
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
