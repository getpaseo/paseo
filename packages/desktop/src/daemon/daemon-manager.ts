import { readFileSync } from "node:fs";
import path from "node:path";
import { app, ipcMain, powerMonitor } from "electron";
import log from "electron-log/main";
import {
  readDaemonInstance,
  isSameDaemonInstance,
  type DaemonInstance,
} from "@getpaseo/server/daemon-files";
import {
  createDesktopAttachmentManager,
  type DesktopAttachmentManager,
} from "../features/attachments.js";
import type { startDaemonInstance, stopDaemonInstance } from "@getpaseo/server/daemon-control";
import type { AppUpdateCheckIntent, AppReleaseChannel } from "../features/app-update-types.js";
import type {
  AppUpdateInstallResult,
  checkForAppUpdate,
  downloadAndInstallUpdate,
} from "../features/auto-updater.js";

function loadDaemonControl() {
  return import("@getpaseo/server/daemon-control");
}

function loadAutoUpdater() {
  return import("../features/auto-updater.js");
}
import {
  getBundledCliShimPath,
  getCliInstallStatus,
  installCli,
  uninstallCli,
} from "../integrations/cli-install/index.js";
import { loginShellEnv } from "../login-shell-env.js";
import { getPaseoHome } from "../paseo-home.js";
import { createDaemonLifecycle } from "./daemon-lifecycle.js";
import { windowTransport } from "./local-transport.js";
import { createNodeEntrypointInvocation, resolveDaemonRunnerEntrypoint } from "./runtime-paths.js";
import {
  ExternalCliCommandError,
  runExternalCliJsonCommand,
  runExternalCliTextCommand,
} from "./cli/external.js";
import {
  createDesktopSettingsCommandHandlers,
  type DesktopCommandHandler,
} from "../settings/desktop-settings-commands.js";
import {
  createOutputMuteCommandHandlers,
  type OutputMuteController,
} from "../features/output-mute/index.js";
import type { DesktopSettings } from "../settings/desktop-settings.js";
import { getDesktopSettingsStore } from "../settings/desktop-settings-electron.js";
import { isRunningUnderARM64Translation } from "../system/arm64-translation.js";
import { describeSandbox } from "../diagnostics/sandbox.js";
import { getDesktopAppLogs } from "../diagnostics/app-logs.js";
import { getDesktopUpdaterDiagnostics } from "../diagnostics/updater.js";
import {
  deleteLegacySkillSelection,
  readLegacySkillSelection,
} from "../integrations/legacy-skill-selection.js";
import { tailFile } from "../diagnostics/tail-file.js";

const DAEMON_LOG_FILENAME = "daemon.log";
const ownedLaunches = new WeakMap<
  DesktopDaemonRuntime,
  { home: string; instance: DaemonInstance }
>();
const daemonLifecycles = new WeakMap<
  DesktopDaemonRuntime,
  ReturnType<typeof createDaemonLifecycle<DesktopDaemonStatus>>
>();

function daemonLifecycleFor(runtime: DesktopDaemonRuntime = defaultDaemonRuntime) {
  let lifecycle = daemonLifecycles.get(runtime);
  if (!lifecycle) {
    lifecycle = createDaemonLifecycle((signal) => startDaemon(runtime, signal));
    daemonLifecycles.set(runtime, lifecycle);
  }
  return lifecycle;
}

type DesktopDaemonState = "starting" | "running" | "stopped" | "errored";
const DESKTOP_DAEMON_STOP_REASON_VALUES = [
  "manual_ipc",
  "settings",
  "host_remove",
  "quit",
  "app_update",
  "version_mismatch",
  "restart",
] as const;
export type DesktopDaemonStopReason = (typeof DESKTOP_DAEMON_STOP_REASON_VALUES)[number];

const DESKTOP_DAEMON_STOP_REASONS = new Set<string>(DESKTOP_DAEMON_STOP_REASON_VALUES);
const DEFAULT_DESKTOP_DAEMON_STOP_REASON: DesktopDaemonStopReason = "manual_ipc";

export interface DesktopDaemonStatus {
  serverId: string;
  status: DesktopDaemonState;
  listen: string | null;
  ownerEndpoint?: string;
  hostname: string | null;
  pid: number | null;
  home: string;
  version: string | null;
  desktopManaged: boolean;
  ownedByDesktop: boolean;
  startedAt: string | null;
  error: string | null;
}

export interface DesktopDaemonRuntime {
  home(): Promise<string>;
  getSettings(): Promise<DesktopSettings>;
  readInstance(home: string): Promise<DaemonInstance | null>;
  startInstance(
    input: Parameters<typeof startDaemonInstance>[0],
  ): Promise<Awaited<ReturnType<typeof startDaemonInstance>>>;
  stopInstance(
    home: string,
    options: Parameters<typeof stopDaemonInstance>[1],
  ): Promise<Awaited<ReturnType<typeof stopDaemonInstance>>>;
  probeJson(args: string[]): Promise<Record<string, unknown>>;
  probeText(args: string[]): Promise<string>;
  createInvocation():
    | ReturnType<typeof createNodeEntrypointInvocation>
    | Promise<ReturnType<typeof createNodeEntrypointInvocation>>;
  getBundledCliShimPath(): string;
  resolveAppVersion(): string;
  platform(): NodeJS.Platform;
  logLifecycle(message: string, details?: Record<string, unknown>): void;
}

export interface DesktopAppUpdater {
  checkForAppUpdate: typeof checkForAppUpdate;
  downloadAndInstallUpdate: typeof downloadAndInstallUpdate;
}

interface DesktopDaemonLogs {
  logPath: string;
  contents: string;
}

function parseReleaseChannel(
  args: Record<string, unknown> | undefined,
): AppReleaseChannel | undefined {
  if (args?.releaseChannel === "nightly") {
    return "nightly";
  }
  if (args?.releaseChannel === "stable") {
    return "stable";
  }
  return undefined;
}

function parseAppUpdateCheckIntent(
  args: Record<string, unknown> | undefined,
): AppUpdateCheckIntent {
  return args?.intent === "manual" ? "manual" : "automatic";
}

function parseDesktopDaemonStopReason(
  args: Record<string, unknown> | undefined,
): DesktopDaemonStopReason {
  const reason = args?.reason;
  if (typeof reason === "string" && DESKTOP_DAEMON_STOP_REASONS.has(reason)) {
    return reason as DesktopDaemonStopReason;
  }
  return DEFAULT_DESKTOP_DAEMON_STOP_REASON;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

export function isDesktopManagedDaemonRunningSync(): boolean {
  const ownedLaunch = ownedLaunches.get(defaultDaemonRuntime);
  if (!ownedLaunch) return false;
  try {
    const lock = JSON.parse(readFileSync(path.join(ownedLaunch.home, "paseo.pid"), "utf8"));
    return isSameDaemonInstance(lock, ownedLaunch.instance) && isProcessRunning(lock.pid);
  } catch {
    return false;
  }
}

export async function stopDesktopDaemonViaCli(
  reason: DesktopDaemonStopReason = DEFAULT_DESKTOP_DAEMON_STOP_REASON,
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<void> {
  await stopDesktopDaemon(reason, undefined, runtime);
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (typeof err === "object" && err !== null && "code" in err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

function logDesktopDaemonLifecycle(message: string, details?: Record<string, unknown>): void {
  log.info("[desktop daemon]", message, {
    pid: process.pid,
    ...details,
  });
}

function statusFromDaemonProbe(
  payload: Record<string, unknown>,
  home: string,
  runtime: DesktopDaemonRuntime,
): DesktopDaemonStatus {
  const ownedLaunch = ownedLaunches.get(runtime);
  const local = typeof payload.localDaemon === "string" ? payload.localDaemon : "stopped";
  const processAlive = local === "running" || local === "not_ready";
  let status: DesktopDaemonState = "stopped";
  if (local === "not_ready") status = "starting";
  if (local === "running") status = "running";
  const pid = processAlive && typeof payload.pid === "number" ? payload.pid : null;
  const startedAt = typeof payload.startedAt === "string" ? payload.startedAt : null;
  return {
    serverId: typeof payload.serverId === "string" ? payload.serverId : "",
    status,
    listen: typeof payload.listen === "string" ? payload.listen : null,
    ownerEndpoint: typeof payload.ownerEndpoint === "string" ? payload.ownerEndpoint : undefined,
    hostname:
      status === "running" && typeof payload.hostname === "string" ? payload.hostname : null,
    pid,
    home,
    version: typeof payload.daemonVersion === "string" ? payload.daemonVersion : null,
    desktopManaged: payload.desktopManaged === true,
    startedAt,
    ownedByDesktop: Boolean(
      ownedLaunch &&
      ownedLaunch.home === home &&
      isSameDaemonIdentity({ pid, startedAt }, ownedLaunch.instance),
    ),
    error: null,
  };
}

function resolveDesktopAppVersion(): string {
  if (app.isPackaged) {
    return app.getVersion();
  }

  try {
    const packageJsonPath = path.join(__dirname, "..", "..", "package.json");
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof pkg.version === "string" && pkg.version.trim().length > 0) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back to Electron's default version if the package metadata is unavailable.
  }

  return app.getVersion();
}

const defaultDaemonRuntime: DesktopDaemonRuntime = {
  home: async () => getPaseoHome(),
  getSettings: () => getDesktopSettingsStore().get(),
  readInstance: (home) => readDaemonInstance(home),
  startInstance: async (input) => (await loadDaemonControl()).startDaemonInstance(input),
  stopInstance: async (home, options) =>
    (await loadDaemonControl()).stopDaemonInstance(home, options),
  probeJson: async (args) => (await runExternalCliJsonCommand(args)) as Record<string, unknown>,
  probeText: (args) => runExternalCliTextCommand(args),
  createInvocation: async () =>
    createNodeEntrypointInvocation({
      entrypoint: resolveDaemonRunnerEntrypoint(),
      argvMode: "node-script",
      args: [],
      baseEnv: await loginShellEnv.whenReady(),
    }),
  getBundledCliShimPath: () => getBundledCliShimPath(),
  resolveAppVersion: () => resolveDesktopAppVersion(),
  platform: () => process.platform,
  logLifecycle: (message, details) => logDesktopDaemonLifecycle(message, details),
};

// ---------------------------------------------------------------------------
// Daemon lifecycle
// ---------------------------------------------------------------------------

export async function resolveDesktopDaemonStatus(
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<DesktopDaemonStatus> {
  const home = await runtime.home();

  try {
    // The app polls this while no local daemon runs. Answer that case in-process,
    // since launching the CLI once per poll keeps spawning processes while idle.
    if (!(await runtime.readInstance(home))) {
      return statusFromDaemonProbe({ localDaemon: "stopped" }, home, runtime);
    }

    const payload = await runtime.probeJson(["daemon", "status", "--home", home, "--json"]);
    return statusFromDaemonProbe(payload, home, runtime);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    runtime.logLifecycle("resolveStatus failed", { error: errorMessage });
    return {
      serverId: "",
      status: "errored",
      listen: null,
      hostname: null,
      pid: null,
      home,
      version: null,
      desktopManaged: false,
      ownedByDesktop: false,
      startedAt: null,
      error: errorMessage,
    };
  }
}

function normalizeVersion(version: string | null): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^v/i, "");
}

function shouldRestartForVersion(
  current: DesktopDaemonStatus,
  runtime: DesktopDaemonRuntime,
): boolean {
  if (!current.desktopManaged) return false;
  const appVersion = normalizeVersion(runtime.resolveAppVersion());
  const daemonVersion = normalizeVersion(current.version);
  return Boolean(appVersion && daemonVersion && appVersion !== daemonVersion);
}

function assertBuiltInDaemonManagementEnabled(settings: DesktopSettings): void {
  if (!settings.daemon.manageBuiltInDaemon) {
    throw new Error("Built-in daemon management is disabled.");
  }
}

async function launchDaemon(
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
  signal?: AbortSignal,
): Promise<DesktopDaemonStatus> {
  const home = await runtime.home();
  const invocation = await runtime.createInvocation();
  try {
    const { instance, spawned } = await runtime.startInstance({
      home,
      timeoutMs: 30_000,
      ...(signal ? { signal } : {}),
      ...invocation,
      env: { ...invocation.env, PASEO_CLI: runtime.getBundledCliShimPath() },
      mode: "managed",
      desktopManaged: true,
      onAcquired: (acquired) => {
        ownedLaunches.set(runtime, { home, instance: acquired });
      },
    });
    if (spawned) return statusOfSpawnedDaemon(home, instance);
  } catch (error) {
    const { DaemonInstanceError } = await loadDaemonControl();
    if (!(error instanceof DaemonInstanceError && error.code === "DAEMON_NOT_READY")) throw error;
  }
  return resolveDesktopDaemonStatus(runtime);
}

/**
 * Starts the built-in daemon before the renderer loads and asks for it. The renderer's own
 * request joins this start, or runs its own and reports the error if this one already failed.
 *
 * Only a home with no running daemon is started early. Reusing or replacing a running daemon
 * needs a CLI status check, which would compete with creating the window. An unpackaged build
 * waits too: only its renderer knows whether it was pointed at another local daemon.
 */
export async function prestartManagedDaemon(): Promise<void> {
  if (!app.isPackaged) return;
  try {
    const settings = await getDesktopSettingsStore().get();
    if (!settings.daemon.manageBuiltInDaemon) return;
    if (await defaultDaemonRuntime.readInstance(await defaultDaemonRuntime.home())) return;
    await daemonLifecycleFor().start();
  } catch (error) {
    logDesktopDaemonLifecycle("early start failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** A start in flight already read the settings, so turning management off has to cancel it. */
async function patchDesktopSettings(patch: unknown): Promise<DesktopSettings> {
  const settings = await getDesktopSettingsStore().patch(patch);
  if (!settings.daemon.manageBuiltInDaemon) {
    daemonLifecycleFor().cancelStart(
      "The daemon start was cancelled because built-in daemon management was turned off.",
    );
  }
  return settings;
}

export function isDesktopDaemonStarting(): boolean {
  return daemonLifecycleFor().isStarting();
}

/** For quit: cancels a start in flight, waits for its process to exit, and allows no other. */
export async function endDesktopDaemonStarts(): Promise<void> {
  await daemonLifecycleFor().endStarts();
}

async function startDaemon(
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
  signal?: AbortSignal,
): Promise<DesktopDaemonStatus> {
  assertBuiltInDaemonManagementEnabled(await runtime.getSettings());

  const current = await resolveDesktopDaemonStatus(runtime);
  signal?.throwIfAborted();
  runtime.logLifecycle("initial status check before start", {
    status: current.status,
    pid: current.pid,
    listen: current.listen,
    serverId: current.serverId || null,
    error: current.error,
    desktopManaged: current.desktopManaged,
  });
  if (current.status === "running" || current.status === "starting") {
    if (shouldRestartForVersion(current, runtime)) {
      runtime.logLifecycle("daemon version mismatch, restarting", {
        appVersion: normalizeVersion(runtime.resolveAppVersion()),
        daemonVersion: normalizeVersion(current.version),
      });
      await stopCurrentDaemon("version_mismatch", undefined, runtime);
    } else {
      return current;
    }
  }

  return launchDaemon(runtime, signal);
}

interface DesktopDaemonStopSelection {
  home: string;
  instance: DaemonInstance;
  owned: boolean;
  keepTerminals: boolean;
  launchedThisSession: boolean;
}

function isSameDaemonIdentity(
  observed: { pid: number | null; startedAt: string | null },
  expected: DaemonInstance,
): boolean {
  if (observed.pid === null || observed.startedAt === null) return false;
  return isSameDaemonInstance({ pid: observed.pid, startedAt: observed.startedAt }, expected);
}

/**
 * Captures the running daemon this stop owns. Returns null when there is nothing to stop, or
 * when the caller neither owns the instance nor may replace it.
 */
async function selectDesktopDaemonStop(
  reason: DesktopDaemonStopReason,
  confirmedInstance?: { pid: number; startedAt: string },
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<DesktopDaemonStopSelection | null> {
  const home = await runtime.home();
  const instance = await runtime.readInstance(home);
  const ownedLaunch = ownedLaunches.get(runtime);
  const launchedThisSession = Boolean(
    instance &&
    ownedLaunch &&
    ownedLaunch.home === home &&
    isSameDaemonIdentity(instance, ownedLaunch.instance),
  );
  const owned = launchedThisSession || (await replacesDesktopDaemon(reason, instance, runtime));
  const explicit =
    reason === "manual_ipc" &&
    confirmedInstance &&
    instance &&
    isSameDaemonIdentity(confirmedInstance, instance);
  if (confirmedInstance && instance && !explicit)
    throw new Error(
      "Daemon changed since confirmation; inspect its current home and PID before stopping it.",
    );
  if (!instance || (!owned && !explicit)) return null;
  return {
    home,
    instance,
    owned,
    keepTerminals: keepsTerminalsOnStop(reason, runtime.platform()),
    launchedThisSession,
  };
}

async function stopSelectedDesktopDaemon(
  selection: DesktopDaemonStopSelection,
  reason: DesktopDaemonStopReason,
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<void> {
  runtime.logLifecycle("stopping captured supervisor", {
    reason,
    pid: selection.instance.pid,
    owned: selection.owned,
    keepTerminals: selection.keepTerminals,
  });
  await stopCapturedDaemon({
    home: selection.home,
    instance: selection.instance,
    reason,
    keepTerminals: selection.keepTerminals,
    stopInstance: (home, options) => runtime.stopInstance(home, options),
    runCliJson: (args) => runtime.probeJson(args),
    log: (message, details) => runtime.logLifecycle(message, details),
  });
  const launch = ownedLaunches.get(runtime);
  if (
    selection.launchedThisSession &&
    launch &&
    isSameDaemonInstance(selection.instance, launch.instance)
  )
    ownedLaunches.delete(runtime);
}

/** For a daemon just spawned from this app's bundle, paseo.pid and the app version say it all. */
function statusOfSpawnedDaemon(home: string, instance: DaemonInstance): DesktopDaemonStatus {
  return {
    serverId: instance.serverId ?? "",
    status: "running",
    listen: instance.listen,
    ownerEndpoint: instance.ownerEndpoint,
    hostname: instance.hostname,
    pid: instance.pid,
    home,
    version: resolveDesktopAppVersion(),
    desktopManaged: true,
    ownedByDesktop: true,
    startedAt: instance.startedAt,
    error: null,
  };
}

export async function stopDesktopDaemon(
  reason: DesktopDaemonStopReason = DEFAULT_DESKTOP_DAEMON_STOP_REASON,
  confirmedInstance?: { pid: number; startedAt: string },
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<DesktopDaemonStatus> {
  // Checked before the stop cancels a start in flight, which may be a daemon the user never saw.
  if (confirmedInstance) {
    const home = await runtime.home();
    const instance = await runtime.readInstance(home);
    if (!instance || !isConfirmedInstance(instance, confirmedInstance)) {
      throw new DaemonChangedSinceConfirmationError();
    }
  }
  return daemonLifecycleFor(runtime).stop(() =>
    stopCurrentDaemon(reason, confirmedInstance, runtime),
  );
}

class DaemonChangedSinceConfirmationError extends Error {
  constructor() {
    super(
      "Daemon changed since confirmation; inspect its current home and PID before stopping it.",
    );
  }
}

function isConfirmedInstance(
  instance: DaemonInstance,
  confirmed: { pid: number; startedAt: string },
): boolean {
  return instance.pid === confirmed.pid && instance.startedAt === confirmed.startedAt;
}

async function stopCurrentDaemon(
  reason: DesktopDaemonStopReason,
  confirmedInstance: { pid: number; startedAt: string } | undefined,
  runtime: DesktopDaemonRuntime,
): Promise<DesktopDaemonStatus> {
  const selection = await selectDesktopDaemonStop(reason, confirmedInstance, runtime);
  if (!selection) return resolveDesktopDaemonStatus(runtime);
  await stopSelectedDesktopDaemon(selection, reason, runtime);
  return resolveDesktopDaemonStatus(runtime);
}

/** An app update or a version mismatch replaces the daemon with the one this Desktop bundles. */
function isReplacement(reason: DesktopDaemonStopReason): boolean {
  return reason === "app_update" || reason === "version_mismatch";
}

/**
 * While Desktop manages the built-in daemon, a replacement applies to every daemon Desktop
 * launched, which `paseo.pid` records as `desktopManaged`. That includes one an earlier Desktop
 * session left running. Other automatic stops apply only to a daemon this session launched.
 */
async function replacesDesktopDaemon(
  reason: DesktopDaemonStopReason,
  instance: DaemonInstance | null,
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<boolean> {
  if (!isReplacement(reason) || instance?.desktopManaged !== true) return false;
  return (await runtime.getSettings()).daemon.manageBuiltInDaemon;
}

export interface StopCapturedDaemonInput {
  home: string;
  instance: DaemonInstance;
  reason: DesktopDaemonStopReason;
  keepTerminals: boolean;
  stopInstance?: typeof stopDaemonInstance;
  runCliJson?: typeof runExternalCliJsonCommand;
  log?: typeof logDesktopDaemonLifecycle;
}

/** Stops the supervisor desktop captured, keeping its terminals when asked and supported. */
export async function stopCapturedDaemon(input: StopCapturedDaemonInput): Promise<void> {
  const stopInstance = input.stopInstance ?? (await loadDaemonControl()).stopDaemonInstance;
  const runCliJson = input.runCliJson ?? runExternalCliJsonCommand;
  const logLifecycle = input.log ?? logDesktopDaemonLifecycle;
  const stop = (keep: boolean) =>
    stopInstance(input.home, {
      instance: input.instance,
      timeoutMs: 15_000,
      keepTerminals: keep,
      requestShutdown: async (ready) => {
        await runCliJson([
          "daemon",
          "stop",
          "--host",
          ready.ownerEndpoint ?? ready.listen,
          ...(keep ? ["--keep-terminals"] : []),
          "--json",
        ]);
      },
    });
  try {
    await stop(input.keepTerminals);
  } catch (error) {
    // The CLI refuses a keep stop before sending anything when the daemon predates the feature;
    // that daemon closes terminals on every stop, as every upgrade did before.
    if (
      !input.keepTerminals ||
      !(error instanceof ExternalCliCommandError) ||
      error.code !== "TERMINALS_KEEP_UNSUPPORTED"
    ) {
      throw error;
    }
    const version = typeof error.error?.version === "string" ? error.error.version : "unknown";
    logLifecycle(`daemon v${version} cannot keep terminals; stopping it and closing them`, {
      reason: input.reason,
      pid: input.instance.pid,
    });
    await stop(false);
  }
}

/**
 * Whether a desktop stop keeps the daemon's terminals running for the daemon that replaces it.
 * Only when one comes straight back (an app update, a version-mismatch restart), and never on
 * Windows: a surviving terminal worker runs Paseo.exe and would lock the install folder the
 * update replaces. Quit, Settings, host removal and manual stops close terminals.
 */
export function keepsTerminalsOnStop(
  reason: DesktopDaemonStopReason,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") return false;
  return isReplacement(reason);
}

async function restartDaemon(
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<DesktopDaemonStatus> {
  const home = await runtime.home();
  await runtime.probeJson(["daemon", "restart", "--home", home, "--json"]);
  return resolveDesktopDaemonStatus(runtime);
}

/**
 * Restores the daemon an app update stopped before the installer launched. A failed launch
 * leaves the app running, so keeping the daemon down would strand its agent sessions. A failed
 * restart is reported next to the update failure instead of replacing it.
 */
async function restartDaemonAfterFailedUpdate(
  result: AppUpdateInstallResult,
  selectedInstance: DaemonInstance,
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<AppUpdateInstallResult> {
  let recoveryError: string | null = null;
  let recoveryWarning: string | null = null;
  let recoveryStatus: DesktopDaemonState | "errored" = "errored";
  try {
    const current = await resolveDesktopDaemonStatus(runtime);
    if (current.status === "running" || current.status === "starting") {
      const isSelected = isSameDaemonIdentity(current, selectedInstance);
      if (isSelected) {
        recoveryStatus = current.status;
        if (current.status === "starting") {
          recoveryWarning = "Desktop daemon is still waiting for a listener.";
        } else {
          recoveryError = "The supervisor selected for the update stop is still running.";
        }
      } else {
        runtime.logLifecycle(
          "skipping daemon recovery after failed app update because another supervisor owns the home",
          { stoppedPid: selectedInstance.pid, currentPid: current.pid },
        );
        return result;
      }
    } else if (current.status === "stopped") {
      assertBuiltInDaemonManagementEnabled(await runtime.getSettings());
      const status = await launchDaemon(runtime);
      recoveryStatus = status.status;
      if (status.status === "running") {
        runtime.logLifecycle("restarted daemon after failed app update", {
          status: status.status,
        });
        return result;
      }
      if (status.status === "starting") {
        recoveryWarning = "Desktop daemon is still waiting for a listener.";
      } else {
        recoveryError =
          status.error ?? `Desktop daemon did not become ready (status: ${status.status})`;
      }
    } else {
      recoveryStatus = current.status;
      recoveryError = `Could not confirm daemon status before recovery: ${current.error ?? `status was ${current.status}`}`;
    }
  } catch (error) {
    recoveryError = error instanceof Error ? error.message : String(error);
  }
  const recoveryFailure =
    recoveryWarning ??
    `Desktop daemon could not be restarted: ${recoveryError ?? "unknown recovery error"}`;
  runtime.logLifecycle("failed to restart daemon after failed app update", {
    status: recoveryStatus,
    error: recoveryFailure,
  });
  return {
    ...result,
    message: `${result.message} ${recoveryFailure}`,
    errorMessage: result.errorMessage
      ? `${result.errorMessage}; ${recoveryFailure}`
      : recoveryFailure,
  };
}

async function getDaemonLogs(
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<DesktopDaemonLogs> {
  const logPath = path.join(await runtime.home(), DAEMON_LOG_FILENAME);
  return {
    logPath,
    contents: tailFile(logPath, 100),
  };
}

async function getCliDaemonStatus(
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<string> {
  const home = await runtime.home();
  return await runtime.probeText(["daemon", "status", "--home", home]);
}

async function getLocalDaemonVersion(
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<{ version: string | null; error: string | null }> {
  const status = await resolveDesktopDaemonStatus(runtime);
  if (status.status !== "running") {
    return { version: null, error: "Daemon is not running." };
  }
  return {
    version: status.version,
    error: status.version ? null : "Running daemon did not report a version.",
  };
}

async function resolveRequestedReleaseChannel(
  args: Record<string, unknown> | undefined,
  runtime: DesktopDaemonRuntime = defaultDaemonRuntime,
): Promise<AppReleaseChannel> {
  const explicit = parseReleaseChannel(args);
  if (explicit) return explicit;
  try {
    return (await runtime.getSettings()).releaseChannel;
  } catch (error) {
    console.warn(
      "[auto-updater] Failed to read release channel from desktop settings, defaulting to stable:",
      error,
    );
    return "stable";
  }
}

// ---------------------------------------------------------------------------
// IPC registration
// ---------------------------------------------------------------------------

export function createDaemonCommandHandlers(options: {
  attachments?: DesktopAttachmentManager;
  daemonRuntime?: DesktopDaemonRuntime;
  updater?: DesktopAppUpdater;
  outputMute: OutputMuteController;
}): Record<string, DesktopCommandHandler> {
  const attachments = options.attachments ?? createDesktopAttachmentManager();
  const daemonRuntime = options.daemonRuntime ?? defaultDaemonRuntime;
  return {
    ...createDesktopSettingsCommandHandlers({ settingsStore: getDesktopSettingsStore() }),
    patch_desktop_settings: (args) => patchDesktopSettings(args),
    ...createOutputMuteCommandHandlers({ controller: options.outputMute }),
    desktop_get_runtime_info: () => ({
      appVersion: daemonRuntime.resolveAppVersion(),
      runningUnderARM64Translation: isRunningUnderARM64Translation(),
    }),
    desktop_daemon_status: () => resolveDesktopDaemonStatus(daemonRuntime),
    start_desktop_daemon: () => daemonLifecycleFor(daemonRuntime).start(),
    stop_desktop_daemon: (args) =>
      stopDesktopDaemon(
        parseDesktopDaemonStopReason(args),
        typeof args?.pid === "number" && typeof args.startedAt === "string"
          ? { pid: args.pid, startedAt: args.startedAt }
          : undefined,
        daemonRuntime,
      ),
    restart_desktop_daemon: () => restartDaemon(daemonRuntime),
    desktop_daemon_logs: () => getDaemonLogs(daemonRuntime),
    desktop_sandbox_diagnostics: () =>
      describeSandbox({
        disabled: app.commandLine.hasSwitch("no-sandbox"),
        launcherReason: process.env.PASEO_DESKTOP_SANDBOX_REASON,
      }),
    desktop_app_logs: () => getDesktopAppLogs(),
    desktop_update_diagnostics: () => getDesktopUpdaterDiagnostics(),
    desktop_get_system_idle_time: () => powerMonitor.getSystemIdleTime() * 1000,
    cli_daemon_status: () => getCliDaemonStatus(daemonRuntime),
    write_attachment_base64: (args, context) =>
      attachments.writeAttachmentBase64(args ?? {}, context?.senderWebContentsId),
    write_attachment_bytes: (args, context) =>
      attachments.writeAttachmentBytes(args ?? {}, context?.senderWebContentsId),
    copy_attachment_file: (args, context) =>
      attachments.copyAttachmentFileToManagedStorage(args ?? {}, context?.senderWebContentsId),
    read_file_base64: (args, context) =>
      attachments.readManagedFileBase64(args ?? {}, context?.senderWebContentsId),
    find_attachment_file: (args, context) =>
      attachments.findManagedAttachmentFile(args ?? {}, context?.senderWebContentsId),
    delete_attachment_file: (args, context) =>
      attachments.deleteManagedAttachmentFile(args ?? {}, context?.senderWebContentsId),
    garbage_collect_attachment_files: (args, context) =>
      attachments.garbageCollectManagedAttachmentFiles(args ?? {}, context?.senderWebContentsId),
    open_local_daemon_transport: (args, context) =>
      windowTransport(context?.senderWebContentsId).open(args),
    send_local_daemon_transport_message: (args, context) => {
      return windowTransport(context?.senderWebContentsId).send(
        args as { sessionId: string; text?: string; binaryBase64?: string },
      );
    },
    close_local_daemon_transport: (args, context) => {
      const sessionId =
        typeof args === "object" && args !== null && "sessionId" in args
          ? (args as { sessionId: string }).sessionId
          : "";
      if (sessionId) windowTransport(context?.senderWebContentsId).close(sessionId);
    },
    check_app_update: async (args) => {
      const currentVersion = daemonRuntime.resolveAppVersion();
      const releaseChannel = await resolveRequestedReleaseChannel(args, daemonRuntime);
      const intent = parseAppUpdateCheckIntent(args);
      const updater = options?.updater ?? (await loadAutoUpdater());
      return updater.checkForAppUpdate({
        currentVersion,
        releaseChannel,
        intent,
      });
    },
    install_app_update: async (args) => {
      const updater = options?.updater ?? (await loadAutoUpdater());
      const currentVersion = daemonRuntime.resolveAppVersion();
      let daemonReplacedDuringUpdate = false;
      let selectedDaemonForUpdate: DaemonInstance | null = null;
      const result = await updater.downloadAndInstallUpdate(
        {
          currentVersion,
          releaseChannel: await resolveRequestedReleaseChannel(args, daemonRuntime),
        },
        async () => {
          await options.outputMute.restoreAll();
          try {
            const selection = await selectDesktopDaemonStop("app_update", undefined, daemonRuntime);
            if (!selection) return;
            selectedDaemonForUpdate = selection.instance;
            await stopSelectedDesktopDaemon(selection, "app_update", daemonRuntime);
          } catch (error) {
            const { DaemonInstanceError } = await loadDaemonControl();
            if (error instanceof DaemonInstanceError && error.code === "DAEMON_REPLACED") {
              daemonReplacedDuringUpdate = true;
            }
            throw error;
          }
        },
      );
      if (result.installed || !selectedDaemonForUpdate || daemonReplacedDuringUpdate) {
        if (daemonReplacedDuringUpdate && !result.installed) {
          daemonRuntime.logLifecycle(
            "skipping daemon recovery after failed app update because another supervisor replaced it",
            { error: result.errorMessage ?? result.message },
          );
        }
        return result;
      }
      return restartDaemonAfterFailedUpdate(result, selectedDaemonForUpdate, daemonRuntime);
    },
    get_local_daemon_version: () => getLocalDaemonVersion(daemonRuntime),
    install_cli: () => installCli(),
    uninstall_cli: () => uninstallCli(),
    get_cli_install_status: () => getCliInstallStatus(),
    read_legacy_skill_selection: () => readLegacySkillSelection(),
    delete_legacy_skill_selection: () => deleteLegacySkillSelection(),
  };
}

export function registerDaemonManager(options: {
  attachments?: DesktopAttachmentManager;
  outputMute: OutputMuteController;
}): void {
  const handlers = createDaemonCommandHandlers(options);

  ipcMain.handle("paseo:invoke", async (event, command: string, args?: Record<string, unknown>) => {
    const handler = handlers[command];
    if (!handler) {
      throw new Error(`Unknown desktop command: ${command}`);
    }
    return await handler(args, { senderWebContentsId: event.sender.id });
  });
}
