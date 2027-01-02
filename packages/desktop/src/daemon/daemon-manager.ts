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
import type { stopDaemonInstance } from "@getpaseo/server/daemon-control";
import type { AppUpdateCheckIntent, AppReleaseChannel } from "../features/app-update-types.js";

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
import { readOwnerDaemonStatus } from "./owner-status.js";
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
let ownedLaunch: { home: string; instance: DaemonInstance } | null = null;
const daemonLifecycle = createDaemonLifecycle(startDaemon);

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
): Promise<void> {
  await stopDesktopDaemon(reason);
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
): DesktopDaemonStatus {
  const local = typeof payload.localDaemon === "string" ? payload.localDaemon : "stopped";
  const processAlive = local === "running" || local === "not_ready";
  let status: DesktopDaemonState = "stopped";
  if (local === "not_ready") status = "starting";
  if (local === "running") status = "running";
  return {
    serverId: typeof payload.serverId === "string" ? payload.serverId : "",
    status,
    listen: typeof payload.listen === "string" ? payload.listen : null,
    ownerEndpoint: typeof payload.ownerEndpoint === "string" ? payload.ownerEndpoint : undefined,
    hostname:
      status === "running" && typeof payload.hostname === "string" ? payload.hostname : null,
    pid: processAlive && typeof payload.pid === "number" ? payload.pid : null,
    home,
    version: typeof payload.daemonVersion === "string" ? payload.daemonVersion : null,
    desktopManaged: payload.desktopManaged === true,
    startedAt: typeof payload.startedAt === "string" ? payload.startedAt : null,
    ownedByDesktop: Boolean(
      ownedLaunch &&
      ownedLaunch.home === home &&
      payload.pid === ownedLaunch.instance.pid &&
      payload.startedAt === ownedLaunch.instance.startedAt,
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

// ---------------------------------------------------------------------------
// Daemon lifecycle
// ---------------------------------------------------------------------------

async function probeOwnedDaemon(
  home: string,
  instance: DaemonInstance,
  ownerEndpoint: string,
): Promise<Record<string, unknown>> {
  const live = await readOwnerDaemonStatus(ownerEndpoint).catch((error: unknown) => {
    logDesktopDaemonLifecycle("owner status request failed", {
      pid: instance.pid,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  // The daemon can exit, restart its worker, or be replaced while it answers.
  const current = await readDaemonInstance(home);
  if (!current) return { localDaemon: "stopped" };
  if (!isSameDaemonInstance(instance, current)) {
    throw new Error("Daemon was replaced while reading its status.");
  }
  if (!current.listen) return { ...current, localDaemon: "not_ready" };
  return {
    ...current,
    localDaemon: "running",
    serverId: live?.serverId ?? current.serverId,
    daemonVersion: live?.version,
  };
}

export async function resolveDesktopDaemonStatus(): Promise<DesktopDaemonStatus> {
  const home = await getPaseoHome();

  try {
    const instance = await readDaemonInstance(home);
    if (!instance) return statusFromDaemonProbe({ localDaemon: "stopped" }, home);
    if (!instance.listen) {
      return statusFromDaemonProbe({ ...instance, localDaemon: "not_ready" }, home);
    }
    if (instance.ownerEndpoint) {
      const payload = await probeOwnedDaemon(home, instance, instance.ownerEndpoint);
      return statusFromDaemonProbe(payload, home);
    }

    // Without owner IPC the daemon is reachable only through its network listener. The CLI owns
    // password, device key, and COMPAT(ownerIpc) authentication for that listener.
    const payload = (await runExternalCliJsonCommand([
      "daemon",
      "status",
      "--home",
      home,
      "--json",
    ])) as Record<string, unknown>;
    return statusFromDaemonProbe(payload, home);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logDesktopDaemonLifecycle("resolveStatus failed", { error: errorMessage });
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

function shouldRestartForVersion(current: DesktopDaemonStatus): boolean {
  if (!current.desktopManaged) return false;
  const appVersion = normalizeVersion(resolveDesktopAppVersion());
  const daemonVersion = normalizeVersion(current.version);
  return Boolean(appVersion && daemonVersion && appVersion !== daemonVersion);
}

function assertBuiltInDaemonManagementEnabled(settings: DesktopSettings): void {
  if (!settings.daemon.manageBuiltInDaemon) {
    throw new Error("Built-in daemon management is disabled.");
  }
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
    if (await readDaemonInstance(await getPaseoHome())) return;
    await daemonLifecycle.start();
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
    daemonLifecycle.cancelStart(
      "The daemon start was cancelled because built-in daemon management was turned off.",
    );
  }
  return settings;
}

export function isDesktopDaemonStarting(): boolean {
  return daemonLifecycle.isStarting();
}

/** For quit: cancels a start in flight, waits for its process to exit, and allows no other. */
export async function endDesktopDaemonStarts(): Promise<void> {
  await daemonLifecycle.endStarts();
}

async function startDaemon(signal: AbortSignal): Promise<DesktopDaemonStatus> {
  assertBuiltInDaemonManagementEnabled(await getDesktopSettingsStore().get());

  const current = await resolveDesktopDaemonStatus();
  signal.throwIfAborted();
  logDesktopDaemonLifecycle("initial status check before start", {
    status: current.status,
    pid: current.pid,
    listen: current.listen,
    serverId: current.serverId || null,
    error: current.error,
    desktopManaged: current.desktopManaged,
  });
  if (current.status === "running" || current.status === "starting") {
    if (shouldRestartForVersion(current)) {
      logDesktopDaemonLifecycle("daemon version mismatch, restarting", {
        appVersion: normalizeVersion(resolveDesktopAppVersion()),
        daemonVersion: normalizeVersion(current.version),
      });
      await stopCurrentDaemon("version_mismatch");
    } else {
      return current;
    }
  }

  const { startDaemonInstance, DaemonInstanceError } = await loadDaemonControl();
  const home = await getPaseoHome();
  const invocation = createNodeEntrypointInvocation({
    entrypoint: resolveDaemonRunnerEntrypoint(),
    argvMode: "node-script",
    args: [],
    baseEnv: await loginShellEnv.whenReady(),
  });
  try {
    const { instance, spawned } = await startDaemonInstance({
      home,
      timeoutMs: 30_000,
      signal,
      ...invocation,
      env: { ...invocation.env, PASEO_CLI: getBundledCliShimPath() },
      mode: "managed",
      desktopManaged: true,
      onAcquired: (acquired) => {
        ownedLaunch = { home, instance: acquired };
      },
    });
    if (spawned) return statusOfSpawnedDaemon(home, instance);
  } catch (error) {
    if (!(error instanceof DaemonInstanceError && error.code === "DAEMON_NOT_READY")) throw error;
  }
  // Another supervisor took the home, or ours is not ready yet: only a status check can tell.
  return resolveDesktopDaemonStatus();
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
): Promise<DesktopDaemonStatus> {
  // Checked before the stop cancels a start in flight, which may be a daemon the user never saw.
  if (confirmedInstance) {
    const instance = await readDaemonInstance(await getPaseoHome());
    if (!instance || !isConfirmedInstance(instance, confirmedInstance)) {
      throw new DaemonChangedSinceConfirmationError();
    }
  }
  return daemonLifecycle.stop(() => stopCurrentDaemon(reason, confirmedInstance));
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
  confirmedInstance?: { pid: number; startedAt: string },
): Promise<DesktopDaemonStatus> {
  const home = await getPaseoHome();
  const instance = await readDaemonInstance(home);
  const launchedThisSession = Boolean(
    instance &&
    ownedLaunch &&
    ownedLaunch.home === home &&
    isSameDaemonInstance(instance, ownedLaunch.instance),
  );
  const owned = launchedThisSession || (await replacesDesktopDaemon(reason, instance));
  const explicit =
    reason === "manual_ipc" &&
    confirmedInstance &&
    instance &&
    isConfirmedInstance(instance, confirmedInstance);
  // No instance is fine: cancelling the start already stopped the confirmed daemon.
  if (confirmedInstance && instance && !explicit) throw new DaemonChangedSinceConfirmationError();
  if (!instance || (!owned && !explicit)) return resolveDesktopDaemonStatus();
  const keepTerminals = keepsTerminalsOnStop(reason, process.platform);
  logDesktopDaemonLifecycle("stopping captured supervisor", {
    reason,
    pid: instance.pid,
    owned,
    keepTerminals,
  });
  await stopCapturedDaemon({ home, instance, reason, keepTerminals });
  if (launchedThisSession) ownedLaunch = null;
  return resolveDesktopDaemonStatus();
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
): Promise<boolean> {
  if (!isReplacement(reason) || instance?.desktopManaged !== true) return false;
  return (await getDesktopSettingsStore().get()).daemon.manageBuiltInDaemon;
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

async function restartDaemon(): Promise<DesktopDaemonStatus> {
  const home = await getPaseoHome();
  await runExternalCliJsonCommand(["daemon", "restart", "--home", home, "--json"]);
  return resolveDesktopDaemonStatus();
}

async function getDaemonLogs(): Promise<DesktopDaemonLogs> {
  const logPath = path.join(await getPaseoHome(), DAEMON_LOG_FILENAME);
  return {
    logPath,
    contents: tailFile(logPath, 100),
  };
}

async function getCliDaemonStatus(): Promise<string> {
  return await runExternalCliTextCommand(["daemon", "status", "--home", await getPaseoHome()]);
}

async function getLocalDaemonVersion(): Promise<{ version: string | null; error: string | null }> {
  const status = await resolveDesktopDaemonStatus();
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
): Promise<AppReleaseChannel> {
  const explicit = parseReleaseChannel(args);
  if (explicit) return explicit;
  try {
    return (await getDesktopSettingsStore().get()).releaseChannel;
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
  outputMute: OutputMuteController;
}): Record<string, DesktopCommandHandler> {
  const attachments = options.attachments ?? createDesktopAttachmentManager();
  return {
    ...createDesktopSettingsCommandHandlers({ settingsStore: getDesktopSettingsStore() }),
    patch_desktop_settings: (args) => patchDesktopSettings(args),
    ...createOutputMuteCommandHandlers({ controller: options.outputMute }),
    desktop_get_runtime_info: () => ({
      appVersion: resolveDesktopAppVersion(),
      runningUnderARM64Translation: isRunningUnderARM64Translation(),
    }),
    desktop_daemon_status: () => resolveDesktopDaemonStatus(),
    start_desktop_daemon: () => daemonLifecycle.start(),
    stop_desktop_daemon: (args) =>
      stopDesktopDaemon(
        parseDesktopDaemonStopReason(args),
        typeof args?.pid === "number" && typeof args.startedAt === "string"
          ? { pid: args.pid, startedAt: args.startedAt }
          : undefined,
      ),
    restart_desktop_daemon: () => restartDaemon(),
    desktop_daemon_logs: () => getDaemonLogs(),
    desktop_sandbox_diagnostics: () =>
      describeSandbox({
        disabled: app.commandLine.hasSwitch("no-sandbox"),
        launcherReason: process.env.PASEO_DESKTOP_SANDBOX_REASON,
      }),
    desktop_app_logs: () => getDesktopAppLogs(),
    desktop_update_diagnostics: () => getDesktopUpdaterDiagnostics(),
    desktop_get_system_idle_time: () => powerMonitor.getSystemIdleTime() * 1000,
    cli_daemon_status: () => getCliDaemonStatus(),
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
      const currentVersion = resolveDesktopAppVersion();
      const releaseChannel = await resolveRequestedReleaseChannel(args);
      const intent = parseAppUpdateCheckIntent(args);
      const { checkForAppUpdate } = await loadAutoUpdater();
      return checkForAppUpdate({
        currentVersion,
        releaseChannel,
        intent,
      });
    },
    install_app_update: async (args) => {
      const currentVersion = resolveDesktopAppVersion();
      const { downloadAndInstallUpdate } = await loadAutoUpdater();
      return downloadAndInstallUpdate(
        { currentVersion, releaseChannel: await resolveRequestedReleaseChannel(args) },
        async () => {
          await options.outputMute.restoreAll();
          await stopDesktopDaemon("app_update");
        },
      );
    },
    get_local_daemon_version: () => getLocalDaemonVersion(),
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
