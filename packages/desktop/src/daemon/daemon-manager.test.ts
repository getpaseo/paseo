import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonInstanceError, type DaemonInstance } from "@getpaseo/server/daemon-control";

import { createDesktopAttachmentManager } from "../features/attachments";
import type { AppUpdateInstallResult } from "../features/auto-updater";
import type { OutputMuteController } from "../features/output-mute/index";
import { DEFAULT_DESKTOP_SETTINGS, type DesktopSettings } from "../settings/desktop-settings";
import { ExternalCliCommandError } from "./cli/external";
import {
  createDaemonCommandHandlers as createDaemonCommandHandlersImpl,
  keepsTerminalsOnStop,
  stopCapturedDaemon,
  type DesktopAppUpdater,
  type DesktopDaemonRuntime,
  type DesktopDaemonStatus,
  type DesktopDaemonStopReason,
} from "./daemon-manager";

const defaultOutputMute: OutputMuteController = {
  setWindowDesired: async () => {},
  restoreAll: async () => {},
};

function createDaemonCommandHandlers(
  options: Omit<Parameters<typeof createDaemonCommandHandlersImpl>[0], "outputMute"> & {
    outputMute?: OutputMuteController;
  } = {},
) {
  return createDaemonCommandHandlersImpl({
    ...options,
    outputMute: options.outputMute ?? defaultOutputMute,
  });
}

const mocks = vi.hoisted(() => ({
  paseoHome: "",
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
    isPackaged: true,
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
    patch: vi.fn(),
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
    if (originalPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = originalPaseoHome;
    }
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  type FakeDaemonPhase = "stopped" | "running" | "starting";
  type FakeStartOutcome = "running" | "starting" | "error";
  type FakeStopOutcome = "stopped" | "stop-failed" | "replaced" | "stop-unconfirmed";

  interface FakeDaemonRuntimeOptions {
    home: string;
    initialPhase?: "stopped" | "running";
    version?: string;
    desktopManaged?: boolean;
    platform?: NodeJS.Platform;
    settings?: DesktopSettings;
    startOutcome?: FakeStartOutcome;
    startError?: Error;
    stopOutcome?: FakeStopOutcome;
    failStatusProbes?: number;
  }

  class FakeDaemonRuntime implements DesktopDaemonRuntime {
    readonly state: { phase: FakeDaemonPhase; instance: DaemonInstance | null };
    readonly startCalls: Array<Parameters<DesktopDaemonRuntime["startInstance"]>[0]> = [];
    readonly stopCalls: Array<{
      home: string;
      options: Parameters<DesktopDaemonRuntime["stopInstance"]>[1];
    }> = [];
    readonly probeJsonCalls: string[][] = [];
    readonly version: string;
    readonly desktopManaged: boolean;
    readonly settings: DesktopSettings;
    startOutcome: FakeStartOutcome;
    startError: Error | undefined;
    stopOutcome: FakeStopOutcome;
    private readonly homePath: string;
    private readonly platformName: NodeJS.Platform;
    private startedAtSequence = 1;
    private statusVersionOverride: string | null = null;
    private statusProbeFailuresRemaining: number;

    constructor(options: FakeDaemonRuntimeOptions) {
      this.homePath = options.home;
      this.version = options.version ?? "1.2.3";
      this.desktopManaged = options.desktopManaged ?? true;
      this.platformName = options.platform ?? process.platform;
      this.settings = options.settings ?? DEFAULT_DESKTOP_SETTINGS;
      this.startOutcome = options.startOutcome ?? "running";
      this.startError = options.startError;
      this.stopOutcome = options.stopOutcome ?? "stopped";
      this.statusProbeFailuresRemaining = options.failStatusProbes ?? 0;
      if (options.initialPhase === "running") {
        this.state = { phase: "running", instance: this.createInstance("running") };
      } else {
        this.state = { phase: "stopped", instance: null };
      }
    }

    home(): string {
      return this.homePath;
    }

    async getSettings(): Promise<DesktopSettings> {
      return this.settings;
    }

    async readInstance(home: string): Promise<DaemonInstance | null> {
      if (home !== this.homePath) return null;
      return this.state.phase === "stopped" ? null : this.state.instance;
    }

    async startInstance(
      input: Parameters<DesktopDaemonRuntime["startInstance"]>[0],
    ): Promise<Awaited<ReturnType<DesktopDaemonRuntime["startInstance"]>>> {
      this.startCalls.push(input);
      if (this.state.phase !== "stopped" && this.state.instance) {
        return { instance: this.state.instance, spawned: false };
      }
      if (this.startOutcome === "error") {
        this.state.phase = "stopped";
        this.state.instance = null;
        throw this.startError ?? new Error("spawn ENOENT");
      }
      const nextPhase: FakeDaemonPhase = this.startOutcome === "starting" ? "starting" : "running";
      const instance = this.createInstance(nextPhase);
      this.state.phase = nextPhase;
      this.state.instance = instance;
      input.onAcquired?.(instance);
      if (nextPhase === "starting") {
        throw new DaemonInstanceError("DAEMON_NOT_READY", "daemon is not ready");
      }
      return { instance, spawned: true };
    }

    async stopInstance(
      home: string,
      options: Parameters<DesktopDaemonRuntime["stopInstance"]>[1],
    ): Promise<Awaited<ReturnType<DesktopDaemonRuntime["stopInstance"]>>> {
      this.stopCalls.push({ home, options });
      if (home !== this.homePath) throw new Error(`Unexpected daemon home: ${home}`);
      const selected = options?.instance;
      const current = this.state.instance;
      if (selected) {
        if (!current || current.pid !== selected.pid || current.startedAt !== selected.startedAt) {
          throw new DaemonInstanceError(
            "DAEMON_REPLACED",
            `Supervisor changed for ${home}; refusing to stop PID ${selected.pid}.`,
          );
        }
      }
      if (!current) {
        return { action: "not_running", pid: null, forced: false, usedLifecycleRpc: false };
      }
      if (this.stopOutcome === "stop-unconfirmed") {
        throw new DaemonInstanceError(
          "STOP_NOT_CONFIRMED",
          "Timed out waiting for supervisor to exit",
        );
      }
      if (this.stopOutcome === "replaced") {
        const replacement = this.createInstance("running", { pid: current.pid + 1 });
        this.state.phase = "running";
        this.state.instance = replacement;
        throw new DaemonInstanceError(
          "DAEMON_REPLACED",
          `Supervisor changed for ${home}; stop of PID ${current.pid} was not confirmed.`,
        );
      }
      this.state.phase = "stopped";
      this.state.instance = null;
      if (this.stopOutcome === "stop-failed") {
        throw new Error("stop not confirmed");
      }
      return {
        action: "stopped",
        pid: current.pid,
        forced: false,
        usedLifecycleRpc: true,
      };
    }

    simulateExternalSupervisor(version = "0.9.0"): DaemonInstance {
      const replacement = this.createInstance("running", {
        pid: (this.state.instance?.pid ?? process.pid) + 1,
      });
      this.state.phase = "running";
      this.state.instance = replacement;
      this.statusVersionOverride = version;
      return replacement;
    }

    async probeJson(args: string[]): Promise<Record<string, unknown>> {
      this.probeJsonCalls.push(args);
      if (args[0] === "daemon" && args[1] === "status") {
        if (this.statusProbeFailuresRemaining > 0) {
          this.statusProbeFailuresRemaining -= 1;
          throw new Error("status probe failed");
        }
        return this.statusPayload();
      }
      return { action: "ok" };
    }

    async probeText(_args: string[]): Promise<string> {
      return "fake daemon status";
    }

    createInvocation(): ReturnType<DesktopDaemonRuntime["createInvocation"]> {
      return { command: "node", args: ["fake-daemon-runner.js"], env: { PATH: "/usr/bin" } };
    }

    getBundledCliShimPath(): string {
      return "/fixture/paseo-cli-shim";
    }

    resolveAppVersion(): string {
      return this.version;
    }

    platform(): NodeJS.Platform {
      return this.platformName;
    }

    logLifecycle(): void {}

    private nextStartedAt(): string {
      return new Date(Date.UTC(2026, 0, 1, 0, 0, this.startedAtSequence++)).toISOString();
    }

    private createInstance(
      phase: "running" | "starting",
      overrides?: Partial<DaemonInstance>,
    ): DaemonInstance {
      return {
        pid: process.pid,
        startedAt: this.nextStartedAt(),
        hostname: hostname(),
        uid: process.getuid?.() ?? 0,
        listen: phase === "running" ? "127.0.0.1:6799" : null,
        desktopManaged: this.desktopManaged,
        ...overrides,
      };
    }

    private statusPayload(): Record<string, unknown> {
      const instance = this.state.instance;
      if (this.state.phase === "stopped" || !instance) {
        return {
          localDaemon: "stopped",
          pid: null,
          startedAt: null,
          listen: null,
          hostname: null,
          desktopManaged: false,
        };
      }
      if (this.state.phase === "starting") {
        return {
          localDaemon: "not_ready",
          pid: instance.pid,
          startedAt: instance.startedAt,
          listen: null,
          hostname: instance.hostname,
          desktopManaged: this.desktopManaged,
        };
      }
      return {
        localDaemon: "running",
        pid: instance.pid,
        startedAt: instance.startedAt,
        listen: instance.listen,
        hostname: instance.hostname,
        daemonVersion:
          this.statusVersionOverride ?? (this.stopOutcome === "replaced" ? "0.9.0" : this.version),
        desktopManaged: this.desktopManaged,
        serverId: "srv_restarted",
      };
    }
  }

  type InstallerOutcome = "fails" | "starts" | "fails-before-quit";

  function createInstallerFake(
    outcome: InstallerOutcome,
    afterQuit?: () => void,
  ): DesktopAppUpdater {
    return {
      checkForAppUpdate: async () => {
        throw new Error("checkForAppUpdate is not expected in installer handoff tests");
      },
      downloadAndInstallUpdate: async (_input, onBeforeQuit) => {
        if (outcome === "fails-before-quit") {
          return {
            installed: false,
            version: "1.2.3",
            message: "No update available.",
          };
        }
        try {
          await onBeforeQuit?.();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            installed: false,
            version: "1.2.3",
            message: `Update failed: ${message}`,
            errorMessage: message,
          };
        }
        afterQuit?.();
        if (outcome === "starts") {
          return {
            installed: true,
            version: "1.2.4",
            message: "Update downloaded. The app will restart shortly.",
          };
        }
        return {
          installed: false,
          version: "1.2.3",
          message: "Update failed: Update installer did not start.",
          errorMessage: "Update installer did not start.",
        };
      },
    };
  }

  async function installAppUpdate(
    handlers: ReturnType<typeof createDaemonCommandHandlers>,
    args: Record<string, unknown> = {},
  ): Promise<AppUpdateInstallResult> {
    return (await handlers.install_app_update(args)) as AppUpdateInstallResult;
  }

  async function daemonStatus(
    handlers: ReturnType<typeof createDaemonCommandHandlers>,
  ): Promise<DesktopDaemonStatus> {
    return (await handlers.desktop_daemon_status()) as DesktopDaemonStatus;
  }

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

  it("selects owner IPC for a running local daemon even with a wildcard bind", async () => {
    mkdirSync(mocks.paseoHome);
    const instance = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      hostname: hostname(),
      uid: process.getuid?.() ?? 0,
      listen: "0.0.0.0:6799",
      ownerEndpoint: "/run/user/1000/paseo/owner-0123456789abcdef.sock",
    };
    writeFileSync(path.join(mocks.paseoHome, "paseo.pid"), JSON.stringify(instance));
    mocks.runExternalCliJsonCommand.mockResolvedValue({ ...instance, localDaemon: "running" });
    const status = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();
    expect(status.listen).toBe(instance.listen);
    expect(status.ownerEndpoint).toBe(instance.ownerEndpoint);
    mocks.runExternalCliJsonCommand.mockResolvedValue({
      ...instance,
      ownerEndpoint: undefined,
      localDaemon: "running",
    });
    const older = await createDaemonCommandHandlers({
      outputMute: noopOutputMute,
    }).desktop_daemon_status();
    expect(older.ownerEndpoint).toBeUndefined();
    expect(older.listen).toBe(instance.listen);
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

  it("restarts the desktop daemon when an app update fails after it stopped the daemon", async () => {
    const fake = new FakeDaemonRuntime({ home: mocks.paseoHome, initialPhase: "running" });
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.stopCalls).toHaveLength(1);
    expect(fake.stopCalls[0]?.options).toMatchObject({
      keepTerminals: keepsTerminalsOnStop("app_update", fake.platform()),
    });
    expect(fake.startCalls).toHaveLength(1);
    expect(fake.startCalls[0]).toMatchObject({
      home: mocks.paseoHome,
      mode: "managed",
      desktopManaged: true,
    });
    expect(fake.state.phase).toBe("running");
    expect(fake.state.instance).toMatchObject({
      pid: process.pid,
      desktopManaged: true,
      listen: "127.0.0.1:6799",
    });
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "running",
      ownedByDesktop: true,
      pid: fake.state.instance?.pid,
      desktopManaged: true,
      version: "1.2.3",
      serverId: "srv_restarted",
    });
    expect(result).toEqual({
      installed: false,
      version: "1.2.3",
      message: "Update failed: Update installer did not start.",
      errorMessage: "Update installer did not start.",
    });
  });

  it("leaves the daemon stopped when the app update installer starts", async () => {
    const fake = new FakeDaemonRuntime({ home: mocks.paseoHome, initialPhase: "running" });
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("starts"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.stopCalls).toHaveLength(1);
    expect(fake.startCalls).toHaveLength(0);
    expect(fake.state).toEqual({ phase: "stopped", instance: null });
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "stopped",
      pid: null,
      ownedByDesktop: false,
    });
    expect(result).toEqual({
      installed: true,
      version: "1.2.4",
      message: "Update downloaded. The app will restart shortly.",
    });
  });

  it("does not start the daemon when the install fails before the quit step", async () => {
    const fake = new FakeDaemonRuntime({ home: mocks.paseoHome, initialPhase: "running" });
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails-before-quit"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.stopCalls).toHaveLength(0);
    expect(fake.startCalls).toHaveLength(0);
    expect(fake.state.phase).toBe("running");
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "running",
      ownedByDesktop: false,
    });
    expect(result).toEqual({
      installed: false,
      version: "1.2.3",
      message: "No update available.",
    });
  });

  it("does not start a daemon when the update fails and no daemon was running", async () => {
    const fake = new FakeDaemonRuntime({ home: mocks.paseoHome });
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.stopCalls).toHaveLength(0);
    expect(fake.startCalls).toHaveLength(0);
    expect(fake.state).toEqual({ phase: "stopped", instance: null });
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "stopped",
      pid: null,
    });
    expect(result).toEqual({
      installed: false,
      version: "1.2.3",
      message: "Update failed: Update installer did not start.",
      errorMessage: "Update installer did not start.",
    });
  });

  it("does not restart when built-in daemon management is disabled and the daemon is not owned", async () => {
    const fake = new FakeDaemonRuntime({
      home: mocks.paseoHome,
      initialPhase: "running",
      settings: {
        ...DEFAULT_DESKTOP_SETTINGS,
        daemon: { ...DEFAULT_DESKTOP_SETTINGS.daemon, manageBuiltInDaemon: false },
      },
    });
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.stopCalls).toHaveLength(0);
    expect(fake.startCalls).toHaveLength(0);
    expect(fake.state.phase).toBe("running");
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "running",
      ownedByDesktop: false,
    });
    expect(result).toEqual({
      installed: false,
      version: "1.2.3",
      message: "Update failed: Update installer did not start.",
      errorMessage: "Update installer did not start.",
    });
  });

  it("restores the daemon when the stop fails after an owned daemon was selected", async () => {
    const fake = new FakeDaemonRuntime({
      home: mocks.paseoHome,
      initialPhase: "running",
      stopOutcome: "stop-failed",
    });
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.stopCalls).toHaveLength(1);
    expect(fake.startCalls).toHaveLength(1);
    expect(fake.state.phase).toBe("running");
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "running",
      pid: fake.state.instance?.pid,
      ownedByDesktop: true,
    });
    expect(result).toEqual({
      installed: false,
      version: "1.2.3",
      message: "Update failed: stop not confirmed",
      errorMessage: "stop not confirmed",
    });
  });

  it("does not stop a different supervisor that acquires the home while the installer runs", async () => {
    const fake = new FakeDaemonRuntime({ home: mocks.paseoHome, initialPhase: "running" });
    let foreignInstance: DaemonInstance | null = null;
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails", () => {
        foreignInstance = fake.simulateExternalSupervisor("0.9.0");
      }),
    });

    const result = await installAppUpdate(handlers);

    expect(foreignInstance).not.toBeNull();
    expect(fake.stopCalls).toHaveLength(1);
    expect(fake.startCalls).toHaveLength(0);
    expect(fake.state.instance).toEqual(foreignInstance);
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "running",
      pid: foreignInstance?.pid,
      version: "0.9.0",
      ownedByDesktop: false,
    });
    expect(result).toEqual({
      installed: false,
      version: "1.2.3",
      message: "Update failed: Update installer did not start.",
      errorMessage: "Update installer did not start.",
    });
  });

  it("does not report recovery success when the selected supervisor is still running", async () => {
    const fake = new FakeDaemonRuntime({
      home: mocks.paseoHome,
      initialPhase: "running",
      stopOutcome: "stop-unconfirmed",
    });
    const original = fake.state.instance;
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.startCalls).toHaveLength(0);
    expect(fake.stopCalls).toHaveLength(1);
    expect(fake.state.instance).toEqual(original);
    expect(result.installed).toBe(false);
    expect(result.message).toContain("Update failed: Timed out waiting for supervisor to exit");
    expect(result.message).toContain(
      "Desktop daemon could not be restarted: The supervisor selected for the update stop is still running.",
    );
    expect(result.errorMessage).toContain("still running");
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "running",
      pid: original?.pid,
    });
  });

  it("does not launch when the recovery status probe fails", async () => {
    const fake = new FakeDaemonRuntime({
      home: mocks.paseoHome,
      initialPhase: "running",
      stopOutcome: "stop-unconfirmed",
      failStatusProbes: 1,
    });
    const original = fake.state.instance;
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.startCalls).toHaveLength(0);
    expect(fake.stopCalls).toHaveLength(1);
    expect(fake.state.instance).toEqual(original);
    expect(result.installed).toBe(false);
    expect(result.message).toContain("Update failed: Timed out waiting for supervisor to exit");
    expect(result.message).toContain(
      "Could not confirm daemon status before recovery: status probe failed",
    );
    expect(result.errorMessage).toContain("status probe failed");
    expect(result.message).not.toContain("restarted daemon after failed app update");
    expect(result.message).not.toContain("still running");
  });

  it("keeps the update failure visible when the daemon cannot be restarted", async () => {
    const fake = new FakeDaemonRuntime({
      home: mocks.paseoHome,
      initialPhase: "running",
      startOutcome: "error",
      startError: new Error("spawn ENOENT"),
    });
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.startCalls).toHaveLength(1);
    expect(result.installed).toBe(false);
    expect(result.message).toContain("Update failed: Update installer did not start.");
    expect(result.message).toContain("spawn ENOENT");
    expect(result.errorMessage).toContain("Update installer did not start.");
    expect(result.errorMessage).toContain("spawn ENOENT");
    expect(fake.state).toEqual({ phase: "stopped", instance: null });
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "stopped",
      pid: null,
    });
  });

  it("reports recovery when the restarted daemon never becomes ready", async () => {
    const fake = new FakeDaemonRuntime({
      home: mocks.paseoHome,
      initialPhase: "running",
      startOutcome: "starting",
    });
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.startCalls).toHaveLength(1);
    expect(fake.state.phase).toBe("starting");
    expect(fake.state.instance).toMatchObject({
      pid: process.pid,
      listen: null,
      desktopManaged: true,
    });
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "starting",
      pid: fake.state.instance?.pid,
      listen: null,
      ownedByDesktop: true,
    });
    expect(result.installed).toBe(false);
    expect(result.message).toContain("Update failed: Update installer did not start.");
    expect(result.message).toContain("still waiting for a listener");
    expect(result.message).not.toContain("could not be restarted");
    expect(result.errorMessage).toContain("Update installer did not start.");
    expect(result.errorMessage).toContain("still waiting for a listener");
  });

  it("reports recovery when the restarted supervisor exits before publishing a lock", async () => {
    const fake = new FakeDaemonRuntime({
      home: mocks.paseoHome,
      initialPhase: "running",
      startOutcome: "error",
      startError: new DaemonInstanceError("DAEMON_NOT_READY", "daemon is not ready"),
    });
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails"),
    });

    const result = await installAppUpdate(handlers);

    expect(fake.startCalls).toHaveLength(1);
    expect(fake.state).toEqual({ phase: "stopped", instance: null });
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "stopped",
      pid: null,
    });
    expect(result.message).toContain("Update failed: Update installer did not start.");
    expect(result.message).toContain("Desktop daemon could not be restarted");
    expect(result.message).toContain("status: stopped");
    expect(result.errorMessage).toContain("Update installer did not start.");
    expect(result.errorMessage).toContain("Desktop daemon could not be restarted");
  });

  it("keeps ownership independent across desktop runtimes", async () => {
    const first = createDaemonCommandHandlers({
      daemonRuntime: new FakeDaemonRuntime({ home: "first" }),
    });
    const second = createDaemonCommandHandlers({
      daemonRuntime: new FakeDaemonRuntime({ home: "second" }),
    });
    await first.start_desktop_daemon();
    await second.start_desktop_daemon();
    expect((await daemonStatus(first)).ownedByDesktop).toBe(true);
    expect((await daemonStatus(second)).ownedByDesktop).toBe(true);
  });
  it("does not restart a replacement daemon when another supervisor replaces it during the update stop", async () => {
    const fake = new FakeDaemonRuntime({
      home: mocks.paseoHome,
      initialPhase: "running",
      stopOutcome: "replaced",
    });
    const originalInstance = fake.state.instance;
    const handlers = createDaemonCommandHandlers({
      daemonRuntime: fake,
      updater: createInstallerFake("fails"),
    });

    const result = await installAppUpdate(handlers);

    expect(originalInstance).not.toBeNull();
    expect(fake.startCalls).toHaveLength(0);
    expect(fake.state.phase).toBe("running");
    expect(fake.state.instance).not.toBeNull();
    expect(fake.state.instance).not.toEqual(originalInstance);
    expect(fake.state.instance).toMatchObject({
      pid: (originalInstance?.pid ?? 0) + 1,
      listen: "127.0.0.1:6799",
      desktopManaged: true,
    });
    await expect(daemonStatus(handlers)).resolves.toMatchObject({
      status: "running",
      pid: fake.state.instance?.pid,
      ownedByDesktop: false,
      desktopManaged: true,
    });
    expect(result.installed).toBe(false);
    expect(result.message).toContain("Update failed: Supervisor changed for");
    expect(result.message).toContain(`stop of PID ${originalInstance?.pid} was not confirmed`);
    expect(result.message).not.toContain("could not be restarted");
    expect(result.message).not.toContain("still waiting for a listener");
    expect(fake.stopCalls).toHaveLength(1);
  });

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
    const pidPath = path.join(home, "spawned.pid");
    if (!existsSync(pidPath)) return;
    try {
      process.kill(Number(readFileSync(pidPath, "utf8")), "SIGKILL");
    } catch {
      // It already exited.
    }
  }

  // Stands in for the supervisor: publishes a ready paseo.pid and keeps running.
  function useFakeSupervisor(input: { lockPid?: number } = {}): void {
    const script = `
      const { renameSync, writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const home = process.env.PASEO_HOME;
      writeFileSync(join(home, "spawned.pid"), String(process.pid));
      writeFileSync(join(home, "paseo.pid.tmp"), JSON.stringify({
        ...${JSON.stringify(publishedLock)},
        pid: ${input.lockPid ?? "process.pid"},
        startedAt: new Date().toISOString(),
        desktopManaged: process.env.PASEO_DESKTOP_MANAGED === "1",
      }));
      renameSync(join(home, "paseo.pid.tmp"), join(home, "paseo.pid"));
      setTimeout(() => {}, 60_000);
    `;
    mocks.createNodeEntrypointInvocation.mockReturnValue({
      command: process.execPath,
      args: ["-e", script],
      env: process.env,
    });
  }

  function readLock(): { pid: number; startedAt: string } {
    return JSON.parse(readFileSync(path.join(home, "paseo.pid"), "utf8"));
  }

  function startDesktopDaemon() {
    return createDaemonCommandHandlers({
      outputMute: { setWindowDesired: async () => {}, restoreAll: async () => {} },
    }).start_desktop_daemon();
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
    const older = {
      ...publishedLock,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      serverId: "srv_older",
      desktopManaged: true,
    };
    writeFileSync(path.join(home, "paseo.pid"), JSON.stringify(older));
    mocks.runExternalCliJsonCommand.mockResolvedValue({
      ...older,
      localDaemon: "running",
      daemonVersion: "1.2.2",
    });
    mocks.stopDaemonInstance.mockImplementation(async () => {
      rmSync(path.join(home, "paseo.pid"));
      return { action: "stopped", pid: older.pid, forced: false, usedLifecycleRpc: true };
    });
    useFakeSupervisor();

    const status = await startDesktopDaemon();

    expect(mocks.stopDaemonInstance).toHaveBeenCalledTimes(1);
    expect(mocks.runExternalCliJsonCommand.mock.calls).toEqual([
      [["daemon", "status", "--home", home, "--json"]],
    ]);
    expect(status).toEqual(statusOfStartedDaemon());
  });

  it("asks the daemon for its status when another supervisor takes the home first", async () => {
    mocks.runExternalCliJsonCommand.mockResolvedValue({
      ...publishedLock,
      pid: process.pid,
      localDaemon: "running",
      daemonVersion: "1.2.2",
      desktopManaged: false,
    });
    useFakeSupervisor({ lockPid: process.pid });

    const status = await startDesktopDaemon();

    expect(status).toMatchObject({ version: "1.2.2", desktopManaged: false });
    expect(mocks.runExternalCliJsonCommand).toHaveBeenCalledTimes(1);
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
