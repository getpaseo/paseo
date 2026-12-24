import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDesktopAttachmentManager } from "../features/attachments";
import type { OutputMuteController } from "../features/output-mute/index";
import { DEFAULT_DESKTOP_SETTINGS } from "../settings/desktop-settings";
import { ExternalCliCommandError } from "./cli/external";
import {
  createDaemonCommandHandlers,
  keepsTerminalsOnStop,
  prestartManagedDaemon,
  stopCapturedDaemon,
  type DesktopDaemonStatus,
  type DesktopDaemonStopReason,
} from "./daemon-manager";
import { stopDesktopManagedDaemonOnQuitIfNeeded } from "./quit-lifecycle";

const mocks = vi.hoisted(() => ({
  paseoHome: "",
  isPackaged: true,
  settingsError: null as Error | null,
  settings: {
    releaseChannel: "stable" as "stable" | "nightly",
    updates: {
      mode: "automatic" as "automatic" | "notify" | "off",
    },
    notifications: {
      playSound: true,
    },
    daemon: {
      manageBuiltInDaemon: true,
      keepRunningAfterQuit: true,
    },
  },
  checkForAppUpdate: vi.fn(),
  downloadAndInstallUpdate: vi.fn(),
  runExternalCliJsonCommand: vi.fn(),
  runExternalCliTextCommand: vi.fn(),
  createNodeEntrypointInvocation: vi.fn(
    (): { command: string; args: string[]; env: NodeJS.ProcessEnv } => ({
      command: "node",
      args: [],
      env: {},
    }),
  ),
  spawnProcess: vi.fn(),
  stopDaemonInstance: vi.fn(),
  logInfo: vi.fn(),
  logError: vi.fn(),
  appLogPath: "",
  getElectronLogFile: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => mocks.paseoHome),
    getVersion: vi.fn(() => "1.2.3"),
    get isPackaged() {
      return mocks.isPackaged;
    },
  },
  autoUpdater: undefined,
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  ipcMain: { handle: vi.fn() },
  powerMonitor: { getSystemIdleTime: vi.fn(() => 0) },
}));

vi.mock("electron-log/main", () => ({
  default: {
    info: mocks.logInfo,
    error: mocks.logError,
    transports: {
      file: {
        getFile: mocks.getElectronLogFile,
      },
    },
  },
}));

vi.mock("@getpaseo/server/daemon-control", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  spawnProcess: mocks.spawnProcess,
  stopDaemonInstance: mocks.stopDaemonInstance,
}));

vi.mock("../settings/desktop-settings-electron.js", () => ({
  getDesktopSettingsStore: () => ({
    get: async () => {
      if (mocks.settingsError) {
        throw mocks.settingsError;
      }
      return mocks.settings;
    },
    patch: async (patch: { daemon?: Partial<typeof mocks.settings.daemon> }) => {
      mocks.settings = {
        ...mocks.settings,
        daemon: { ...mocks.settings.daemon, ...patch.daemon },
      };
      return mocks.settings;
    },
    migrateLegacyRendererSettings: vi.fn(),
  }),
}));

vi.mock("./runtime-paths.js", () => ({
  createNodeEntrypointInvocation: mocks.createNodeEntrypointInvocation,
  resolveDaemonRunnerEntrypoint: vi.fn(() => ({
    entryPath: path.join(mocks.paseoHome, "daemon.js"),
    execArgv: [],
  })),
}));

vi.mock("../features/auto-updater.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkForAppUpdate: mocks.checkForAppUpdate,
  downloadAndInstallUpdate: mocks.downloadAndInstallUpdate,
}));

vi.mock("./cli/external.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runExternalCliJsonCommand: mocks.runExternalCliJsonCommand,
  runExternalCliTextCommand: mocks.runExternalCliTextCommand,
}));

const ownerServers: Server[] = [];

async function serveOwnerEndpoint(directory: string, onRequest: RequestListener): Promise<string> {
  const endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\paseo-daemon-manager-${randomUUID()}`
      : path.join(directory, "owner.sock");
  const server = createServer(onRequest);
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  ownerServers.push(server);
  return endpoint;
}

afterEach(async () => {
  await Promise.all(
    ownerServers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

describe("daemon-manager commands", () => {
  let fixtureRoot: string;
  let originalPaseoHome: string | undefined;

  beforeEach(() => {
    fixtureRoot = mkdtempSync(path.join(tmpdir(), "paseo daemon manager "));
    originalPaseoHome = process.env.PASEO_HOME;
    mocks.paseoHome = path.join(fixtureRoot, "home");
    process.env.PASEO_HOME = mocks.paseoHome;
    mocks.appLogPath = path.join(fixtureRoot, "main.log");
    mocks.settingsError = null;
    mocks.settings = DEFAULT_DESKTOP_SETTINGS;
    mocks.checkForAppUpdate.mockReset();
    mocks.downloadAndInstallUpdate.mockReset();
    mocks.runExternalCliJsonCommand.mockReset();
    mocks.runExternalCliTextCommand.mockReset();
    mocks.createNodeEntrypointInvocation.mockReset();
    mocks.createNodeEntrypointInvocation.mockReturnValue({ command: "node", args: [], env: {} });
    mocks.spawnProcess.mockReset();
    mocks.stopDaemonInstance.mockReset();
    mocks.logInfo.mockReset();
    mocks.logError.mockReset();
    mocks.getElectronLogFile.mockReset();
    mocks.getElectronLogFile.mockReturnValue({ path: mocks.appLogPath });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = originalPaseoHome;
    }
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  const noopOutputMute: OutputMuteController = {
    setWindowDesired: async () => {},
    restoreAll: async () => {},
  };

  it("returns the Electron main-process log tail from electron-log", () => {
    writeFileSync(
      mocks.appLogPath,
      Array.from({ length: 105 }, (_value, index) => `main log line ${index + 1}`).join("\n"),
    );
    const handlers = createDaemonCommandHandlers({ outputMute: noopOutputMute });

    expect(handlers.desktop_app_logs()).toEqual({
      logPath: mocks.appLogPath,
      contents: Array.from({ length: 100 }, (_value, index) => `main log line ${index + 6}`).join(
        "\n",
      ),
    });
  });

  it("exposes updater diagnostics through the desktop command boundary", () => {
    const diagnostics = createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_update_diagnostics();

    expect(diagnostics).toMatchObject({
      platform: process.platform,
      currentVersion: "1.2.3",
    });
  });

  it("reports a stopped daemon without launching the CLI when no local daemon runs", async () => {
    mkdirSync(mocks.paseoHome);
    writeFileSync(path.join(mocks.paseoHome, "server-id"), "srv_existing\n");
    mocks.runExternalCliJsonCommand.mockResolvedValue({
      home: mocks.paseoHome,
      pid: null,
      startedAt: null,
      listen: null,
      hostname: null,
      localDaemon: "stopped",
      desktopManaged: false,
      connectedDaemon: "not_probed",
    });

    const status = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();

    expect(status).toMatchObject({ serverId: "", status: "stopped", pid: null });
    expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
  });

  function writeDaemonLock(patch: Record<string, unknown> = {}) {
    mkdirSync(mocks.paseoHome, { recursive: true });
    const lock = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      hostname: hostname(),
      uid: process.getuid?.() ?? 0,
      serverId: "srv_local",
      desktopManaged: true,
      listen: "0.0.0.0:6799",
      ...patch,
    };
    writeFileSync(path.join(mocks.paseoHome, "paseo.pid"), JSON.stringify(lock));
    return lock;
  }

  it("reads a running daemon over owner IPC without the CLI or any credential", async () => {
    const requests: Array<{ url?: string; authorization?: string }> = [];
    const ownerEndpoint = await serveOwnerEndpoint(fixtureRoot, (req, res) => {
      requests.push({ url: req.url, authorization: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ status: "server_info", serverId: "srv_local", version: "1.2.2" }));
    });
    const lock = writeDaemonLock({ ownerEndpoint });
    writeFileSync(path.join(mocks.paseoHome, "local-credential"), "a".repeat(43));
    vi.stubEnv("PASEO_PASSWORD", "secret");

    const status = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();

    expect(status).toEqual({
      serverId: "srv_local",
      status: "running",
      listen: "0.0.0.0:6799",
      ownerEndpoint,
      hostname: lock.hostname,
      pid: lock.pid,
      home: mocks.paseoHome,
      version: "1.2.2",
      desktopManaged: true,
      ownedByDesktop: false,
      startedAt: lock.startedAt,
      error: null,
    });
    expect(requests).toEqual([{ url: "/api/status", authorization: undefined }]);
    expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "refuses the connection",
      serve: async () =>
        process.platform === "win32"
          ? `\\\\.\\pipe\\paseo-daemon-manager-${randomUUID()}`
          : path.join(fixtureRoot, "missing.sock"),
    },
    {
      name: "answers with an error",
      serve: () =>
        serveOwnerEndpoint(fixtureRoot, (_req, res) => {
          res.statusCode = 500;
          res.end(JSON.stringify({ serverId: "srv_other", version: "9.9.9" }));
        }),
    },
    {
      name: "answers with something else",
      serve: () => serveOwnerEndpoint(fixtureRoot, (_req, res) => res.end("<html></html>")),
    },
  ])(
    "keeps a daemon running with an unknown version when its owner IPC $name",
    async ({ serve }) => {
      const ownerEndpoint = await serve();
      writeDaemonLock({ ownerEndpoint });

      const status = await createDaemonCommandHandlers({
        outputMute: noopOutputMute,
      }).desktop_daemon_status();
      expect(status).toMatchObject({
        status: "running",
        serverId: "srv_local",
        ownerEndpoint,
        version: null,
        error: null,
      });
      expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "exits", next: null, expected: { status: "stopped", pid: null } },
    {
      name: "restarts its worker",
      next: { listen: null, serverId: null, ownerEndpoint: undefined },
      expected: { status: "starting", listen: null, version: null },
    },
    {
      name: "is replaced",
      next: { startedAt: new Date(Date.now() + 60_000).toISOString() },
      expected: { status: "errored", error: expect.stringContaining("replaced") },
    },
  ])("does not report stale details when the daemon $name mid-read", async ({ next, expected }) => {
    const ownerEndpoint = await serveOwnerEndpoint(fixtureRoot, (_req, res) => {
      if (next) writeDaemonLock({ ...lock, ...next });
      else rmSync(path.join(mocks.paseoHome, "paseo.pid"));
      res.end(JSON.stringify({ status: "server_info", serverId: "srv_local", version: "1.2.2" }));
    });
    const lock = writeDaemonLock({ ownerEndpoint });

    const status = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();
    expect(status).toMatchObject(expected);
  });

  it("leaves a daemon without owner IPC to the CLI, which owns network authentication", async () => {
    const lock = writeDaemonLock();
    mocks.runExternalCliJsonCommand.mockResolvedValue({
      ...lock,
      localDaemon: "running",
      daemonVersion: "1.0.0",
    });

    const status = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();

    expect(status).toMatchObject({ status: "running", listen: lock.listen, version: "1.0.0" });
    expect(status).toHaveProperty("ownerEndpoint", undefined);
    expect(mocks.runExternalCliJsonCommand).toHaveBeenCalledWith([
      "daemon",
      "status",
      "--home",
      mocks.paseoHome,
      "--json",
    ]);
  });

  it("reports an errored daemon when the local daemon state cannot be read", async () => {
    mkdirSync(mocks.paseoHome);
    writeFileSync(path.join(mocks.paseoHome, "paseo.pid"), "garbage");

    const status = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();

    expect(status).toMatchObject({ serverId: "", status: "errored", pid: null });
    expect(status.error).toBeTruthy();
  });

  it("delegates update checks to checkForAppUpdate even when desktop-settings.json cannot be read", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.checkForAppUpdate.mockResolvedValue({
      hasUpdate: true,
      readyToInstall: false,
      downloading: true,
      currentVersion: "1.2.3",
      latestVersion: "1.2.4",
      body: null,
      date: null,
      errorMessage: null,
    });
    mocks.downloadAndInstallUpdate.mockResolvedValue({
      installed: true,
      version: "1.2.4",
      message: "Update downloaded.",
    });

    mocks.settingsError = new SyntaxError("Unexpected token } in JSON");
    try {
      await createDaemonCommandHandlers({ outputMute: noopOutputMute }).check_app_update({
        intent: "manual",
        releaseChannel: "nightly",
      });
      expect(mocks.checkForAppUpdate).toHaveBeenLastCalledWith({
        currentVersion: "1.2.3",
        releaseChannel: "nightly",
        intent: "manual",
      });

      await createDaemonCommandHandlers({ outputMute: noopOutputMute }).check_app_update({
        intent: "automatic",
      });
      expect(mocks.checkForAppUpdate).toHaveBeenLastCalledWith({
        currentVersion: "1.2.3",
        releaseChannel: "stable",
        intent: "automatic",
      });

      await createDaemonCommandHandlers({ outputMute: noopOutputMute }).install_app_update({});
      expect(mocks.downloadAndInstallUpdate).toHaveBeenLastCalledWith(
        { currentVersion: "1.2.3", releaseChannel: "stable" },
        expect.any(Function),
      );
    } finally {
      mocks.settingsError = null;
      consoleWarn.mockRestore();
    }
  }, 15_000);

  it("awaits outputMute.restoreAll() before stopping the daemon on install_app_update", async () => {
    mkdirSync(mocks.paseoHome);
    const instance = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      hostname: hostname(),
      uid: process.getuid?.() ?? 0,
      listen: "127.0.0.1:6799",
      desktopManaged: true,
    };
    writeFileSync(path.join(mocks.paseoHome, "paseo.pid"), JSON.stringify(instance));

    const events: string[] = [];
    let markRestoreStarted!: () => void;
    const restoreStarted = new Promise<void>((resolve) => {
      markRestoreStarted = resolve;
    });
    let releaseRestore!: () => void;
    const restoreDone = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    mocks.stopDaemonInstance.mockImplementation(async () => {
      events.push("stop-daemon");
      return { action: "stopped", pid: instance.pid, forced: false, usedLifecycleRpc: true };
    });
    mocks.downloadAndInstallUpdate.mockImplementation(
      async (_input: unknown, onBeforeQuit?: () => Promise<void>) => {
        await onBeforeQuit?.();
        events.push("quit-and-install");
        return { installed: true, version: "1.2.4", message: "Update downloaded." };
      },
    );

    const handlers = createDaemonCommandHandlers({
      outputMute: {
        setWindowDesired: async () => {},
        restoreAll: async () => {
          events.push("restore-mute:start");
          markRestoreStarted();
          await restoreDone;
          events.push("restore-mute:done");
        },
      },
    });

    const installPromise = handlers.install_app_update({});
    await restoreStarted;
    expect(events).toEqual(["restore-mute:start"]);

    releaseRestore();
    await installPromise;
    expect(events).toEqual([
      "restore-mute:start",
      "restore-mute:done",
      "stop-daemon",
      "quit-and-install",
    ]);
  });

  it("registers set_output_mute_desired keyed on senderWebContentsId", async () => {
    const calls: string[] = [];
    const handlers = createDaemonCommandHandlers({
      outputMute: {
        setWindowDesired: async (windowId, muted) => {
          calls.push(`desired:${windowId}:${muted}`);
        },
        restoreAll: async () => {
          calls.push("restoreAll");
        },
      },
    });

    await handlers.set_output_mute_desired?.(
      { muted: true, windowId: 999 },
      { senderWebContentsId: 7 },
    );
    await handlers.set_output_mute_desired?.(
      { muted: false, windowId: 999 },
      { senderWebContentsId: 7 },
    );
    expect(calls).toEqual(["desired:7:true", "desired:7:false"]);
  });
});

describe("starting the built-in daemon", () => {
  let fixtureRoot: string;
  let home: string;
  let originalPaseoHome: string | undefined;

  const publishedLock = {
    hostname: "test-host",
    uid: process.getuid?.() ?? 0,
    listen: "127.0.0.1:6799",
    ownerEndpoint: "/run/user/1000/paseo/owner-0123456789abcdef.sock",
    serverId: "srv_started",
  };

  beforeEach(() => {
    fixtureRoot = mkdtempSync(path.join(tmpdir(), "paseo daemon start "));
    originalPaseoHome = process.env.PASEO_HOME;
    home = path.join(fixtureRoot, "home");
    mkdirSync(home);
    mocks.paseoHome = home;
    process.env.PASEO_HOME = home;
    mocks.isPackaged = true;
    mocks.settingsError = null;
    mocks.settings = DEFAULT_DESKTOP_SETTINGS;
    mocks.runExternalCliJsonCommand.mockReset();
    mocks.runExternalCliTextCommand.mockReset();
    mocks.stopDaemonInstance.mockReset();
    mocks.createNodeEntrypointInvocation.mockReset();
  });

  afterEach(async () => {
    if (originalPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = originalPaseoHome;
    }
    killFakeSupervisor();
    // Windows reports a killed process gone before it releases its working directory, and only
    // the asynchronous `rm` retries that.
    await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // The fake records its PID before anything else, so cleanup finds it even when a start fails.
  function killFakeSupervisor(): void {
    for (const pid of spawnedPids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It already exited.
      }
    }
  }

  function spawnedPids(): number[] {
    const pidsPath = path.join(home, "spawned.pids");
    if (!existsSync(pidsPath)) return [];
    return readFileSync(pidsPath, "utf8").trim().split("\n").map(Number);
  }

  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  // Stands in for the supervisor: publishes a ready paseo.pid and keeps running. Like the real
  // one it deletes a stale lock and creates its own, because Windows can refuse to rename over a
  // file the launcher is reading. A held one waits for releaseSupervisor() first, a failing one
  // exits instead of publishing, and a booting one never gets a listen address.
  function useFakeSupervisor(
    input: {
      otherSupervisor?: { pid: number; desktopManaged: boolean; ownerEndpoint: string };
      held?: boolean;
      fails?: boolean;
      booting?: boolean;
    } = {},
  ): void {
    const script = `
      const { appendFileSync, existsSync, rmSync, writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const home = process.env.PASEO_HOME;
      appendFileSync(join(home, "spawned.pids"), process.pid + "\\n");
      function publish() {
        if (${input.fails === true}) process.exit(1);
        rmSync(join(home, "paseo.pid"), { force: true });
        writeFileSync(join(home, "paseo.pid"), JSON.stringify({
          ...${JSON.stringify(input.booting ? { ...publishedLock, listen: null } : publishedLock)},
          pid: process.pid,
          startedAt: new Date().toISOString(),
          desktopManaged: process.env.PASEO_DESKTOP_MANAGED === "1",
          ...${JSON.stringify(input.otherSupervisor ?? {})},
        }), { flag: "wx" });
      }
      function publishWhenReleased() {
        if (${input.held !== true} || existsSync(join(home, "release"))) return publish();
        setTimeout(publishWhenReleased, 5);
      }
      publishWhenReleased();
      setTimeout(() => {}, 60_000);
    `;
    mocks.createNodeEntrypointInvocation.mockReturnValue({
      command: process.execPath,
      args: ["-e", script],
      env: process.env,
    });
  }

  function releaseSupervisor(): void {
    writeFileSync(path.join(home, "release"), "");
  }

  async function supervisorSpawned(count = 1): Promise<void> {
    await vi.waitFor(() => expect(spawnedPids()).toHaveLength(count), { timeout: 10_000 });
  }

  function readLock(): { pid: number; startedAt: string } {
    return JSON.parse(readFileSync(path.join(home, "paseo.pid"), "utf8"));
  }

  function commandHandlers() {
    return createDaemonCommandHandlers({
      outputMute: { setWindowDesired: async () => {}, restoreAll: async () => {} },
    });
  }

  async function startDesktopDaemon(): Promise<DesktopDaemonStatus> {
    return (await commandHandlers().start_desktop_daemon()) as DesktopDaemonStatus;
  }

  function setManageBuiltInDaemon(manageBuiltInDaemon: boolean): void {
    mocks.settings = {
      ...DEFAULT_DESKTOP_SETTINGS,
      daemon: { ...DEFAULT_DESKTOP_SETTINGS.daemon, manageBuiltInDaemon },
    };
  }

  function writeRunningDaemon(): void {
    writeFileSync(
      path.join(home, "paseo.pid"),
      JSON.stringify({
        ...publishedLock,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        desktopManaged: true,
      }),
    );
  }

  function statusOfStartedDaemon() {
    const { pid, startedAt } = readLock();
    return {
      serverId: "srv_started",
      status: "running",
      listen: publishedLock.listen,
      ownerEndpoint: publishedLock.ownerEndpoint,
      hostname: "test-host",
      pid,
      home,
      version: "1.2.3",
      desktopManaged: true,
      ownedByDesktop: true,
      startedAt,
      error: null,
    };
  }

  it("reports a daemon it started from paseo.pid without running the CLI", async () => {
    useFakeSupervisor();

    const status = await startDesktopDaemon();

    expect(status).toEqual(statusOfStartedDaemon());
    expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
    expect(mocks.runExternalCliTextCommand).not.toHaveBeenCalled();
  });

  it("asks a running daemon for its version and replaces an older one", async () => {
    const requests: Array<string | undefined> = [];
    const ownerEndpoint = await serveOwnerEndpoint(fixtureRoot, (req, res) => {
      requests.push(req.url);
      res.end(JSON.stringify({ serverId: "srv_older", version: "1.2.2" }));
    });
    const older = {
      ...publishedLock,
      ownerEndpoint,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      serverId: "srv_older",
      desktopManaged: true,
    };
    writeFileSync(path.join(home, "paseo.pid"), JSON.stringify(older));
    mocks.stopDaemonInstance.mockImplementation(async () => {
      rmSync(path.join(home, "paseo.pid"));
      return { action: "stopped", pid: older.pid, forced: false, usedLifecycleRpc: true };
    });
    useFakeSupervisor();

    const status = await startDesktopDaemon();

    expect(mocks.stopDaemonInstance).toHaveBeenCalledTimes(1);
    expect(requests).toEqual(["/api/status"]);
    expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
    expect(status).toEqual(statusOfStartedDaemon());
  });

  it("asks the daemon for its status when another supervisor takes the home first", async () => {
    const requests: Array<string | undefined> = [];
    const ownerEndpoint = await serveOwnerEndpoint(fixtureRoot, (req, res) => {
      requests.push(req.url);
      res.end(JSON.stringify({ serverId: "srv_started", version: "1.2.2" }));
    });
    useFakeSupervisor({
      otherSupervisor: { pid: process.pid, desktopManaged: false, ownerEndpoint },
    });

    const status = await startDesktopDaemon();

    expect(status).toMatchObject({ version: "1.2.2", desktopManaged: false });
    expect(requests).toEqual(["/api/status"]);
    expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
  });

  it("joins the renderer to the start the main process already began", async () => {
    useFakeSupervisor({ held: true });
    const prestart = prestartManagedDaemon();
    await supervisorSpawned();

    const requested = startDesktopDaemon();
    releaseSupervisor();

    await prestart;
    expect(await requested).toEqual(statusOfStartedDaemon());
    expect(spawnedPids()).toHaveLength(1);
  });

  it("leaves a running daemon to the renderer's start", async () => {
    writeRunningDaemon();
    useFakeSupervisor();

    await prestartManagedDaemon();

    expect(mocks.runExternalCliJsonCommand).not.toHaveBeenCalled();
    expect(spawnedPids()).toEqual([]);
  });

  it("leaves the start to the renderer in an unpackaged build", async () => {
    mocks.isPackaged = false;
    useFakeSupervisor();

    await prestartManagedDaemon();
    expect(spawnedPids()).toEqual([]);

    expect(await startDesktopDaemon()).toMatchObject({ status: "running" });
    expect(spawnedPids()).toHaveLength(1);
  });

  it("starts nothing early while management is off, and starts once it is turned on", async () => {
    setManageBuiltInDaemon(false);
    useFakeSupervisor();

    await prestartManagedDaemon();
    expect(spawnedPids()).toEqual([]);
    await expect(startDesktopDaemon()).rejects.toThrow("Built-in daemon management is disabled.");

    setManageBuiltInDaemon(true);
    expect(await startDesktopDaemon()).toEqual(statusOfStartedDaemon());
  });

  it("starts again on Retry after the early start failed", async () => {
    useFakeSupervisor({ fails: true });
    await prestartManagedDaemon();
    expect(spawnedPids()).toHaveLength(1);

    useFakeSupervisor();

    expect(await startDesktopDaemon()).toEqual(statusOfStartedDaemon());
    expect(spawnedPids()).toHaveLength(2);
  });

  it("gives a renderer that joined a failing early start its error, then a fresh Retry", async () => {
    useFakeSupervisor({ held: true, fails: true });
    const prestart = prestartManagedDaemon();
    await supervisorSpawned();
    const requested = startDesktopDaemon();
    releaseSupervisor();

    await expect(requested).rejects.toMatchObject({ code: "DAEMON_START_FAILED" });
    await prestart;

    useFakeSupervisor();
    expect(await startDesktopDaemon()).toEqual(statusOfStartedDaemon());
  });

  it("starts a new daemon after the first one stopped outside the app", async () => {
    useFakeSupervisor();
    const first = await startDesktopDaemon();
    killFakeSupervisor();
    await vi.waitFor(() => expect(isAlive(spawnedPids()[0])).toBe(false));

    const second = await startDesktopDaemon();

    expect(second).toEqual(statusOfStartedDaemon());
    expect(second.pid).not.toBe(first.pid);
  });

  it("cancels a start in flight when management is turned off, and starts fresh when back on", async () => {
    useFakeSupervisor({ held: true });
    const cancelled = startDesktopDaemon();
    const cancellation = expect(cancelled).rejects.toThrow("cancelled");
    await supervisorSpawned();

    const stopping = commandHandlers().stop_desktop_daemon({ reason: "settings" });
    useFakeSupervisor();
    const restarted = startDesktopDaemon();

    await cancellation;
    expect(await stopping).toMatchObject({ status: "stopped" });
    expect(await restarted).toEqual(statusOfStartedDaemon());
    const [first, second] = spawnedPids();
    expect(isAlive(first)).toBe(false);
    expect(isAlive(second)).toBe(true);
  });

  it("cancels a start in flight when settings turn management off before paseo.pid exists", async () => {
    useFakeSupervisor({ held: true });
    const cancelled = expect(startDesktopDaemon()).rejects.toThrow("management was turned off");
    await supervisorSpawned();

    await commandHandlers().patch_desktop_settings({ daemon: { manageBuiltInDaemon: false } });
    await cancelled;

    expect(isAlive(spawnedPids()[0])).toBe(false);
  });

  it("stops the booting daemon the user confirmed", async () => {
    useFakeSupervisor({ booting: true });
    const cancelled = expect(startDesktopDaemon()).rejects.toThrow("cancelled");
    const { pid, startedAt } = await vi.waitFor(() => readLock(), { timeout: 10_000 });

    const status = await commandHandlers().stop_desktop_daemon({ pid, startedAt });

    expect(status).toMatchObject({ status: "stopped" });
    expect(isAlive(pid)).toBe(false);
    await cancelled;
  });

  it("leaves a start alone when the user confirmed stopping an earlier daemon", async () => {
    useFakeSupervisor({ held: true });
    const started = startDesktopDaemon();
    await supervisorSpawned();

    await expect(
      commandHandlers().stop_desktop_daemon({ pid: 4242, startedAt: "2026-10-21T00:00:00.000Z" }),
    ).rejects.toThrow("Daemon changed since confirmation");

    releaseSupervisor();
    expect(await started).toEqual(statusOfStartedDaemon());
  });

  describe("when the app quits", () => {
    // Quitting is final for a session, so each case gets a manager of its own.
    async function openSession(settings: { keepRunningAfterQuit?: boolean } = {}) {
      vi.resetModules();
      const manager = await import("./daemon-manager");
      mocks.settings = {
        ...DEFAULT_DESKTOP_SETTINGS,
        daemon: { ...DEFAULT_DESKTOP_SETTINGS.daemon, ...settings },
      };
      const handlers = manager.createDaemonCommandHandlers({
        outputMute: { setWindowDesired: async () => {}, restoreAll: async () => {} },
      });
      return {
        prestart: manager.prestartManagedDaemon,
        requestStart: () => Promise.resolve(handlers.start_desktop_daemon()),
        quit: () =>
          stopDesktopManagedDaemonOnQuitIfNeeded({
            settingsStore: { get: async () => mocks.settings },
            isDaemonStarting: manager.isDesktopDaemonStarting,
            endDaemonStarts: manager.endDesktopDaemonStarts,
            isDesktopManagedDaemonRunning: manager.isDesktopManagedDaemonRunningSync,
            stopDaemon: () => manager.stopDesktopDaemon("quit"),
            showShutdownFeedback: () => {},
          }),
      };
    }

    it("stops a daemon that has not written paseo.pid yet, and starts no other", async () => {
      useFakeSupervisor({ held: true });
      const session = await openSession();
      const prestart = session.prestart();
      await supervisorSpawned();

      await session.quit();

      expect(isAlive(spawnedPids()[0])).toBe(false);
      expect(existsSync(path.join(home, "paseo.pid"))).toBe(false);
      await prestart;
      await expect(session.requestStart()).rejects.toThrow("quitting");
      expect(spawnedPids()).toHaveLength(1);
    });

    it("starts nothing when quit comes before the early start spawned a daemon", async () => {
      useFakeSupervisor();
      const session = await openSession();
      const prestart = session.prestart();

      await session.quit();
      await prestart;

      expect(spawnedPids().filter(isAlive)).toEqual([]);
    });

    it("lets a daemon still starting finish when it should outlive the app", async () => {
      useFakeSupervisor({ held: true });
      const session = await openSession({ keepRunningAfterQuit: true });
      const prestart = session.prestart();
      await supervisorSpawned();

      await session.quit();
      releaseSupervisor();
      await prestart;

      expect(spawnedPids().filter(isAlive)).toHaveLength(1);
    });
  });
});

describe("desktop stops and terminals", () => {
  const reasons: DesktopDaemonStopReason[] = [
    "manual_ipc",
    "settings",
    "host_remove",
    "quit",
    "app_update",
    "version_mismatch",
    "restart",
  ];

  it("keeps terminals only for an app update or version-mismatch restart, never on Windows", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(reasons.filter((reason) => keepsTerminalsOnStop(reason, platform))).toEqual([
        "app_update",
        "version_mismatch",
      ]);
    }
    expect(reasons.filter((reason) => keepsTerminalsOnStop(reason, "win32"))).toEqual([]);
  });

  function stopHarness(runCliJson: (args: string[]) => Promise<unknown>) {
    const stops: Array<{ keepTerminals: boolean | undefined }> = [];
    const logged: string[] = [];
    const instance = {
      pid: 4242,
      startedAt: "2026-10-21T00:00:00.000Z",
      hostname: "host",
      uid: 501,
      listen: "127.0.0.1:6799",
      ownerEndpoint: "/run/user/1000/paseo/owner-0123456789abcdef.sock",
    };
    const stopInstance = (async (
      _home: string,
      options: {
        keepTerminals?: boolean;
        requestShutdown?: (ready: { listen: string }) => Promise<void>;
      },
    ) => {
      stops.push({ keepTerminals: options.keepTerminals });
      await options.requestShutdown?.(instance);
      return { action: "stopped", pid: instance.pid, forced: false, usedLifecycleRpc: true };
    }) as unknown as NonNullable<Parameters<typeof stopCapturedDaemon>[0]["stopInstance"]>;
    return {
      stops,
      logged,
      input: {
        home: "/tmp/paseo-home",
        instance,
        stopInstance,
        runCliJson,
        log: (message: string) => logged.push(message),
      } as Omit<Parameters<typeof stopCapturedDaemon>[0], "reason" | "keepTerminals">,
    };
  }

  it("stops a pre-IPC daemon at its advertised address during a version upgrade", async () => {
    const calls: string[][] = [];
    const harness = stopHarness(async (args) => {
      calls.push(args);
      return { action: "shutdown_requested" };
    });
    delete harness.input.instance.ownerEndpoint;
    await stopCapturedDaemon({
      ...harness.input,
      reason: "version_mismatch",
      keepTerminals: false,
    });
    expect(calls).toEqual([["daemon", "stop", "--host", "127.0.0.1:6799", "--json"]]);
  });

  it("asks the daemon to keep its terminals on an app update", async () => {
    const calls: string[][] = [];
    const harness = stopHarness(async (args) => {
      calls.push(args);
      return { action: "shutdown_requested" };
    });

    await stopCapturedDaemon({ ...harness.input, reason: "app_update", keepTerminals: true });

    expect(harness.stops).toEqual([{ keepTerminals: true }]);
    expect(calls).toEqual([
      [
        "daemon",
        "stop",
        "--host",
        "/run/user/1000/paseo/owner-0123456789abcdef.sock",
        "--keep-terminals",
        "--json",
      ],
    ]);
  });

  it("stops a daemon without the capability with its terminals closed, and says so", async () => {
    const calls: string[][] = [];
    const harness = stopHarness(async (args) => {
      calls.push(args);
      if (args.includes("--keep-terminals")) {
        throw new ExternalCliCommandError("refused", {
          code: "TERMINALS_KEEP_UNSUPPORTED",
          version: "0.11.0",
        });
      }
      return { action: "shutdown_requested" };
    });

    await stopCapturedDaemon({ ...harness.input, reason: "app_update", keepTerminals: true });

    expect(harness.stops).toEqual([{ keepTerminals: true }, { keepTerminals: false }]);
    expect(calls[1]).toEqual([
      "daemon",
      "stop",
      "--host",
      "/run/user/1000/paseo/owner-0123456789abcdef.sock",
      "--json",
    ]);
    expect(harness.logged).toContain(
      "daemon v0.11.0 cannot keep terminals; stopping it and closing them",
    );
  });

  it("does not retry a keep stop that failed for another reason", async () => {
    const harness = stopHarness(async () => {
      throw new ExternalCliCommandError("unreachable", { code: "DAEMON_UNREACHABLE" });
    });

    await expect(
      stopCapturedDaemon({ ...harness.input, reason: "app_update", keepTerminals: true }),
    ).rejects.toThrow("unreachable");
    expect(harness.stops).toEqual([{ keepTerminals: true }]);
  });

  it("scopes attachment writes and garbage collection by sender webContentsId", async () => {
    const originalPaseoHome = process.env.PASEO_HOME;
    const tempHome = mkdtempSync(path.join(tmpdir(), "paseo-daemon-attachments-"));
    process.env.PASEO_HOME = tempHome;
    try {
      const attachments = createDesktopAttachmentManager();
      attachments.registerWindow(10);
      attachments.registerWindow(20);
      const handlers = createDaemonCommandHandlers({
        attachments,
        outputMute: {
          setWindowDesired: async () => {},
          restoreAll: async () => {},
        },
      });

      const written = (await handlers.write_attachment_bytes(
        { attachmentId: "att_win10", bytes: new Uint8Array([1, 2, 3]), extension: ".png" },
        { senderWebContentsId: 10 },
      )) as { path: string };
      await handlers.garbage_collect_attachment_files(
        { referencedIds: ["att_win10"] },
        { senderWebContentsId: 10 },
      );

      // Window 20 sweeps with no references; window 10's file must remain readable.
      await expect(
        handlers.garbage_collect_attachment_files(
          { referencedIds: [] },
          { senderWebContentsId: 20 },
        ),
      ).resolves.toBe(0);
      await expect(
        handlers.read_file_base64({ path: written.path }, { senderWebContentsId: 10 }),
      ).resolves.toBe(Buffer.from([1, 2, 3]).toString("base64"));
    } finally {
      if (originalPaseoHome === undefined) {
        delete process.env.PASEO_HOME;
      } else {
        process.env.PASEO_HOME = originalPaseoHome;
      }
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
