import { protectConsoleStreams } from "./diagnostics/console-streams.js";
protectConsoleStreams();

process.emitWarning = (() => {}) as typeof process.emitWarning;

import log from "electron-log/main";

import { loginShellEnv } from "./login-shell-env.js";

import { createBrowserProfileCatalog } from "./features/browser-profile-catalog.js";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  app,
  autoUpdater as electronAutoUpdater,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  Menu,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  protocol,
  screen,
  session,
  shell,
  webContents,
} from "electron";
import { registerDaemonManager } from "./daemon/daemon-manager.js";
import { createDesktopAttachmentManager } from "./features/attachments.js";
import { parsePassthroughCliArgsFromArgv, runPassthroughCli } from "./daemon/cli/passthrough.js";
import { closeAllTransportSessions, registerTransportWindow } from "./daemon/local-transport.js";
import {
  createSystemOutputMuteController,
  registerOutputMuteWindow,
} from "./features/output-mute/index.js";
import {
  applyDesktopWindowChromeMode,
  registerWindowManager,
  getMainWindowChromeOptions,
  resolveWindowBounds,
  setupWindowResizeEvents,
  setupWindowStatePersistence,
  setupDefaultContextMenu,
  buildStandardContextMenuItems,
} from "./window/window-manager.js";
import { createStartupChromeStore, getStartupChromePath } from "./window/startup-chrome.js";
import { setupDarwinCompositorWatchdog } from "./window/compositor-watchdog/index.js";
import { reloadWhenRendererExits } from "./window/renderer-recovery.js";
import { showWindowWhenReady } from "./window/show-when-ready.js";
import { resolveDesktopWindowChromeMode, windowChromeModeArgument } from "./window/chrome.js";
import { registerDialogHandlers, showExternalProtocolPrompt } from "./features/dialogs.js";
import { createExternalProtocolPolicy } from "./features/external-protocol-policy.js";
import {
  registerNotificationHandlers,
  ensureNotificationCenterRegistration,
} from "./features/notifications.js";
import { createExternalUrlOpener } from "./features/opener.js";
import { createBrowserCaptureService } from "./features/browser-capture.js";
import { registerEditorTargetHandlers } from "./features/editor-targets/ipc.js";
import { resolveAppIconPath } from "./features/stamped-icon.js";
import { setupApplicationMenu } from "./features/menu.js";
import {
  BROWSER_NEW_TAB_REQUEST_EVENT,
  buildBrowserPopupWebPreferences,
  decideBrowserWindowOpenRequest,
  getPaseoBrowserIdForWebContents,
  getPaseoBrowserWebContentsForHostWindow,
  getPaseoBrowserWebviewRegistry,
  listRegisteredPaseoBrowserIds,
  isPaseoBrowserWebviewAttach,
  preparePaseoBrowserWebContents,
  PendingBrowserWindowOpenRequests,
  registerBrowserWebviewNavigationGuards,
  unregisterPaseoBrowserFromHost,
  registerAttachedPaseoBrowser,
  setWorkspaceActivePaseoBrowserId,
  unregisterPaseoBrowserHost,
} from "./features/browser-webviews/index.js";
import { isNamedBrowserProfileSlug, parseBrowserPartition } from "./features/browser-partition.js";
import {
  clearPaseoBrowserProfile,
  deleteBrowserProfilePartitionDirectories,
  getLegacyPaseoBrowserProfileSession,
  getPaseoBrowserProfileSessions,
  listBrowserPartitionDirectories,
  listPaseoBrowserProfileGuests,
  pruneOrphanedBrowserProfilePartitions,
  readHostBrowserProxyPartitions,
  readLegacyPaseoBrowserIds,
} from "./features/browser-profile.js";
import {
  extractOrigin,
  installAppSessionPermissions,
  installBrowserWebviewSessionPermissions,
  resolveAppTrustedOrigin,
} from "./features/session-permissions.js";
import {
  BrowserBasicAuthHandler,
  installBrowserBasicAuthOnWebContents,
} from "./features/browser-basic-auth.js";
import {
  BrowserDownloadManager,
  createFileBrowserDownloadSettingsStore,
  installBrowserDownloads,
  readBrowserDownloadActionInput,
  readBrowserDownloadSettingsInput,
} from "./features/browser-downloads.js";
import type { BrowserDownloadEventPayload } from "./features/browser-downloads.js";
import {
  applyProxiedWebContentsPolicy,
  createElectronBrowserProxyController,
} from "./features/browser-proxy/index.js";
import { parseOpenProjectPathFromArgv } from "./open-project-routing.js";
import { detectDevWorktreeName } from "./dev-worktree.js";
import {
  createDesktopWindowOwner,
  type DesktopWindowOwner,
  type OwnedDesktopWindow,
} from "./window/desktop-window-owner.js";
import { createOwnedWindowRegistry } from "./window/owned-window-registry.js";
import { getDesktopSettingsStore } from "./settings/desktop-settings-electron.js";
import { clampWindowStateToWorkAreas, createWindowStateStore } from "./settings/window-state.js";
import {
  endDesktopDaemonStarts,
  isDesktopDaemonStarting,
  isDesktopManagedDaemonRunningSync,
  prestartManagedDaemon,
  stopDesktopDaemonViaCli,
} from "./daemon/daemon-manager.js";
import {
  createQuitLifecycle,
  registerExternalQuitSignals,
  stopDesktopManagedDaemonOnQuitIfNeeded,
} from "./daemon/quit-lifecycle.js";
import { runDesktopStartup } from "./desktop-startup.js";
import { registerBrowserAutomationIpc } from "./features/browser-automation/register.js";
import { BrowserKeyboard } from "./features/browser-keyboard/index.js";
import type { AppReleaseChannel } from "./features/app-update-types.js";
import {
  buildInternalLinkRoute,
  parseInternalLink,
  type PaseoInternalLinkTarget,
} from "@getpaseo/protocol/internal-link";
import { InternalNavigationInbox, parseInternalLinkFromArgv } from "./agent-navigation.js";
import { APP_PRIVILEGED_SCHEME, APP_SCHEME, createAppProtocolHandler } from "./app-scheme.js";

let pendingOpenProjectPath = parseOpenProjectPathFromArgv({
  argv: process.argv,
  isDefaultApp: process.defaultApp,
});
let pendingInternalNavigation = parseInternalLinkFromArgv(process.argv);
const hasPendingGuiLaunchRequest = Boolean(pendingOpenProjectPath || pendingInternalNavigation);
const passthroughCliArgs = hasPendingGuiLaunchRequest
  ? null
  : parsePassthroughCliArgsFromArgv(process.argv);

// Electron console logs can write to stdout, which belongs to the CLI in passthrough mode.
log.transports.console.level = passthroughCliArgs === null ? "info" : false;
log.initialize({ spyRendererConsole: true });

const DEV_SERVER_URL = process.env.EXPO_DEV_URL ?? "http://localhost:8081";
const PASEO_DEBUG = process.env.PASEO_DEBUG === "1";
const DISABLE_SINGLE_INSTANCE_LOCK = process.env.PASEO_DISABLE_SINGLE_INSTANCE_LOCK === "1";
const APP_NAME = process.env.PASEO_TEST_APP_NAME?.trim() || "Paseo";
const DESKTOP_WINDOW_CHROME_MODE = resolveDesktopWindowChromeMode({
  platform: process.platform,
  override: process.env.PASEO_DESKTOP_WINDOW_CONTROLS,
  isPackaged: app.isPackaged,
});
const UPDATE_QUIT_DEADLINE_MS = 5_000;
const pendingBrowserWindowOpenRequests = new PendingBrowserWindowOpenRequests();
const internalNavigationInbox = new InternalNavigationInbox<PaseoInternalLinkTarget>();
const desktopAttachments = createDesktopAttachmentManager();
const outputMute = createSystemOutputMuteController({
  platform: process.platform,
  info: (message, details) => log.info(message, details),
  warn: (message, details) => log.warn(message, details),
});

// A second-instance launch can arrive before the packaged protocol handler,
// IPC handlers, and first window exist. Wait for full bootstrap, not just
// app.whenReady(), before delivering navigation to the renderer.
let resolveBootstrapComplete: () => void;
const bootstrapComplete = new Promise<void>((resolve) => {
  resolveBootstrapComplete = resolve;
});
let bootstrapIsComplete = false;

app.setName(APP_NAME);
log.info("[desktop] app startup", {
  version: app.getVersion(),
  platform: process.platform,
  arch: process.arch,
  isPackaged: app.isPackaged,
});

interface AttachedBrowserInput {
  partition: string;
  browserId: string;
  serverId: string;
  workspaceId: string;
  webContentsId: number;
}

function readAttachedBrowserInput(input: unknown): AttachedBrowserInput | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  const partition = record.partition;
  if (typeof partition !== "string" || parseBrowserPartition(partition) === null) {
    return null;
  }
  if (typeof record.browserId !== "string" || record.browserId.trim().length === 0) {
    return null;
  }
  if (typeof record.serverId !== "string" || record.serverId.trim().length === 0) {
    return null;
  }
  if (typeof record.workspaceId !== "string" || record.workspaceId.trim().length === 0) {
    return null;
  }
  if (
    typeof record.webContentsId !== "number" ||
    !Number.isInteger(record.webContentsId) ||
    record.webContentsId <= 0
  ) {
    return null;
  }
  return {
    partition,
    browserId: record.browserId.trim(),
    serverId: record.serverId.trim(),
    workspaceId: record.workspaceId.trim(),
    webContentsId: record.webContentsId,
  };
}

function readActiveBrowserInput(
  input: unknown,
): { serverId: string; workspaceId: string; browserId: string | null } | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  if (typeof record.serverId !== "string" || record.serverId.trim().length === 0) {
    return null;
  }
  if (typeof record.workspaceId !== "string" || record.workspaceId.trim().length === 0) {
    return null;
  }
  const browserId = typeof record.browserId === "string" ? record.browserId.trim() : null;
  return {
    serverId: record.serverId.trim(),
    workspaceId: record.workspaceId.trim(),
    browserId: browserId || null,
  };
}

const browserKeyboard = new BrowserKeyboard(getPaseoBrowserWebviewRegistry());
browserKeyboard.registerIpc();
const browserProxy = createElectronBrowserProxyController();

function showBrowserWebviewContextMenu(
  win: BrowserWindow,
  contents: Electron.WebContents,
  params: Electron.ContextMenuParams,
): void {
  const menu = Menu.buildFromTemplate([
    ...buildStandardContextMenuItems(contents, params, {
      httpOnlyLinks: true,
      onOpenLink: (url) => {
        void externalUrlOpener.open(url, { parentWindow: win }).catch((error) => {
          log.warn("[browser-webview] failed to open context menu link", error);
        });
      },
    }),
    ...(app.isPackaged
      ? []
      : [
          { type: "separator" as const },
          {
            label: "Inspect Element",
            click: () => {
              log.info("[browser-devtools] inspect-element.request", {
                webContentsId: contents.id,
                browserId: getPaseoBrowserIdForWebContents(contents),
                x: params.x,
                y: params.y,
                isDevToolsOpened: contents.isDevToolsOpened(),
              });
              contents.openDevTools({ mode: "detach" });
              contents.inspectElement(params.x, params.y);
              log.info("[browser-devtools] inspect-element.done", {
                webContentsId: contents.id,
                isDevToolsOpened: contents.isDevToolsOpened(),
              });
            },
          },
        ]),
  ]);
  menu.popup({ window: win });
}

function getBrowserPopupWindowOptions(
  mainWindow: BrowserWindow,
  openerSession: Electron.Session,
): Electron.BrowserWindowConstructorOptions {
  return {
    parent: mainWindow,
    show: true,
    autoHideMenuBar: true,
    webPreferences: buildBrowserPopupWebPreferences(openerSession),
  };
}
function installBrowserWindowOpenHandler(input: {
  contents: Electron.WebContents;
  sourceContents: Electron.WebContents;
  mainWindow: BrowserWindow;
}): void {
  const { contents, sourceContents, mainWindow } = input;

  contents.setWindowOpenHandler(({ url, disposition, frameName, features, postBody }) => {
    const decision = decideBrowserWindowOpenRequest({
      url,
      disposition,
      frameName,
      features,
      hasPostBody: postBody !== undefined && postBody !== null,
    });

    if (decision.kind === "deny") {
      return { action: "deny" };
    }
    if (decision.kind === "popup") {
      return {
        action: "allow",
        overrideBrowserWindowOptions: getBrowserPopupWindowOptions(mainWindow, contents.session),
      };
    }

    const sourceBrowserId = getPaseoBrowserIdForWebContents(sourceContents);
    if (sourceBrowserId) {
      mainWindow.webContents.send(BROWSER_NEW_TAB_REQUEST_EVENT, {
        sourceBrowserId,
        url: decision.url,
      });
    } else {
      pendingBrowserWindowOpenRequests.add(sourceContents.id, decision.url);
    }
    return { action: "deny" };
  });

  contents.on("did-create-window", (popupWindow) => {
    const popupContents = popupWindow.webContents;
    applyProxiedWebContentsPolicy(popupContents, browserProxy.manager);
    registerBrowserWebviewNavigationGuards(popupContents);
    popupContents.on("context-menu", (_event, params) => {
      showBrowserWebviewContextMenu(popupWindow, popupContents, params);
    });
    installBrowserWindowOpenHandler({
      contents: popupContents,
      sourceContents,
      mainWindow,
    });
  });
}

// In dev mode, detect git worktrees and isolate each instance so multiple
// Electron windows can run side-by-side (separate userData = separate lock).
let devWorktreeName: string | null = null;
const forcedUserDataDir = process.env.PASEO_ELECTRON_USER_DATA_DIR?.trim();
if (forcedUserDataDir) {
  app.setPath("userData", forcedUserDataDir);
  log.info("[dev-user-data] forced userData dir:", forcedUserDataDir);
} else if (!app.isPackaged) {
  devWorktreeName = detectDevWorktreeName();
  if (devWorktreeName) {
    app.setPath("userData", path.join(app.getPath("appData"), `Paseo-${devWorktreeName}`));
    log.info("[worktree] isolated userData for worktree:", devWorktreeName);
  }
}

// Allow users to pass Chromium flags via PASEO_ELECTRON_FLAGS for debugging
// rendering issues (e.g. "--disable-gpu --ozone-platform=x11").
// Must run before app.whenReady().
const electronFlags = process.env.PASEO_ELECTRON_FLAGS?.trim();
if (electronFlags) {
  for (const token of electronFlags.split(/\s+/)) {
    const [key, ...rest] = token.replace(/^--/, "").split("=");
    app.commandLine.appendSwitch(key, rest.join("=") || undefined);
  }
  log.info("[electron-flags]", electronFlags);
}

if (process.platform === "linux") {
  // Keep the desktop/dock identity independent of the wrapped Electron filename.
  app.setDesktopName("Paseo.desktop");
  if (!app.commandLine.hasSwitch("class")) app.commandLine.appendSwitch("class", "Paseo");
  log.info("[linux-sandbox]", {
    enabled: !app.commandLine.hasSwitch("no-sandbox"),
    reason: process.env.PASEO_DESKTOP_SANDBOX_REASON ?? "Chromium default",
  });
}

const APP_TRUSTED_ORIGIN = resolveAppTrustedOrigin({
  isPackaged: app.isPackaged,
  appScheme: APP_SCHEME,
  devServerUrl: DEV_SERVER_URL,
});
const startupChromeStore = createStartupChromeStore(getStartupChromePath(app.getPath("userData")));
const externalProtocolPolicy = createExternalProtocolPolicy({
  userDataPath: app.getPath("userData"),
  prompt: showExternalProtocolPrompt,
  onStorageError: (error) => {
    log.warn("[external-protocol] failed to read or persist allowed protocols", error);
  },
});
const externalUrlOpener = createExternalUrlOpener({
  openExternal: async (url: string) => {
    // Linux finds the browser through xdg-open on PATH.
    await loginShellEnv.whenReady();
    await shell.openExternal(url);
  },
  openInternal: (target, options) =>
    desktopWindowOwner.openOrFocusNavigation(target, {
      preferredWindow: options?.parentWindow ? ownedDesktopWindow(options.parentWindow) : null,
    }),
  policy: externalProtocolPolicy,
  trustedOrigin: APP_TRUSTED_ORIGIN,
});

// Each window pulls its own pending open-project path on mount, keyed by
// webContents id, so deep-linked windows (second-instance launches, the
// in-app "Open in new window" action) land on the right project without
// racing a global.
let desktopWindowOwner: DesktopWindowOwner<PaseoInternalLinkTarget>;

if (PASEO_DEBUG) {
  log.info("[open-project] argv:", process.argv);
  log.info("[open-project] isDefaultApp:", process.defaultApp);
  log.info("[open-project] pendingOpenProjectPath:", pendingOpenProjectPath);
}

// The renderer pulls the pending path on mount via IPC — this avoids
// a race where the push event arrives before React registers its listener.
ipcMain.handle("paseo:get-pending-open-project", (event) => {
  const webContentsId = event.sender.id;
  const result = desktopWindowOwner.takePendingProject(webContentsId);
  log.info("[open-project] renderer requested pending path:", {
    webContentsId,
    pendingPath: result,
  });
  return result;
});

ipcMain.handle("paseo:agent-navigation:ready", (event) => {
  return internalNavigationInbox.windowReady(event.sender.id);
});

const profileCatalog = createBrowserProfileCatalog(app.getPath("userData"));
let startupProfilePrune: Promise<void> = Promise.resolve();
ipcMain.handle("paseo:browser:list-profiles", () => profileCatalog.list());
ipcMain.handle("paseo:browser:create-profile", async (_event, input: unknown) => {
  await startupProfilePrune;
  return profileCatalog.create(input);
});
ipcMain.handle("paseo:browser:rename-profile", (_event, input: unknown) =>
  profileCatalog.rename(input),
);
ipcMain.handle("paseo:browser:remove-profile", async (_event, input: unknown) => {
  const slug =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? (input as { slug?: unknown }).slug
      : undefined;
  if (typeof slug !== "string") {
    return { ok: false, code: "invalid" } as const;
  }
  if (slug === "default") {
    return { ok: false, code: "reserved" } as const;
  }
  if (!isNamedBrowserProfileSlug(slug)) {
    return { ok: false, code: "invalid" } as const;
  }
  const removed = await profileCatalog.remove({ slug });
  if (!removed.ok) {
    return removed;
  }
  const userData = app.getPath("userData");
  // The profile's sessions on the local route and on every host route.
  const profileSessions = getPaseoBrowserProfileSessions(
    session,
    await listBrowserPartitionDirectories(userData),
    { slug, hostPartitions: browserProxy.manager.listKnownPartitions() },
  );
  browserProxy.manager.releaseProfile(slug);
  const openGuests = listPaseoBrowserProfileGuests({
    profileSessions,
    webContents: webContents.getAllWebContents(),
  });
  for (const guest of openGuests) {
    getPaseoBrowserWebviewRegistry().unregisterWebContents(guest.id);
    try {
      guest.close({ waitForBeforeUnload: false });
    } catch (error) {
      log.warn("[browser-profile] failed to close guest on profile removal", {
        slug,
        webContentsId: guest.id,
        error,
      });
    }
  }
  try {
    await clearPaseoBrowserProfile({
      profileSessions,
      listGuests: () => [],
      logReloadError: () => {},
    });
    for (const profileSession of profileSessions) {
      profileSession.flushStorageData();
    }
  } catch (error) {
    log.warn("[browser-profile] failed to clear session before deleting partition", {
      slug,
      error,
    });
  }
  try {
    await deleteBrowserProfilePartitionDirectories(userData, slug);
  } catch (error) {
    log.warn("[browser-profile] failed to delete profile partition directory", {
      slug,
      error,
    });
  }
  return { ok: true } as const;
});

ipcMain.handle("paseo:browser:register-attached", (event, rawInput: unknown) => {
  const input = readAttachedBrowserInput(rawInput);
  if (!input) {
    throw new Error("Invalid attached browser registration");
  }
  const registered = registerAttachedPaseoBrowser({
    ...input,
    sender: event.sender,
    sessionFromPartition: (partition) => session.fromPartition(partition),
    isAllowedHostSession: (candidate) => browserProxy.manager.isProxiedSession(candidate),
    findWebContents: (webContentsId) => webContents.fromId(webContentsId) ?? null,
  });
  if (!registered) {
    throw new Error("Attached browser registration was rejected");
  }
  const guest = webContents.fromId(input.webContentsId);
  if (!guest) {
    throw new Error("Attached browser guest disappeared after registration");
  }
  browserKeyboard.attach({ contents: guest, hostContents: event.sender });
  log.info("[browser-webview] registered", {
    browserId: input.browserId,
    webContentsId: input.webContentsId,
    registeredBrowserIds: listRegisteredPaseoBrowserIds(),
  });
  for (const url of pendingBrowserWindowOpenRequests.take(input.webContentsId)) {
    event.sender.send(BROWSER_NEW_TAB_REQUEST_EVENT, {
      sourceBrowserId: input.browserId,
      url,
    });
  }
});

ipcMain.handle("paseo:browser:unregister-workspace-browser", async (event, browserId: unknown) => {
  if (typeof browserId === "string" && browserId.trim().length > 0) {
    const normalizedBrowserId = browserId.trim();
    const hasOtherHost = getPaseoBrowserWebviewRegistry().hasBrowserInOtherHostWindow(
      event.sender.id,
      normalizedBrowserId,
    );
    unregisterPaseoBrowserFromHost(event.sender.id, normalizedBrowserId);
    // COMPAT(browserProfile): added in v0.1.108; remove after 2027-01-15.
    const legacyProfile = hasOtherHost
      ? null
      : getLegacyPaseoBrowserProfileSession(
          session,
          normalizedBrowserId,
          await listBrowserPartitionDirectories(app.getPath("userData")),
        );
    if (legacyProfile) {
      try {
        await clearPaseoBrowserProfile({
          profileSessions: [legacyProfile],
          listGuests: () => [],
          logReloadError: () => {},
        });
      } catch (error) {
        log.warn("[browser-profile] failed to clear legacy tab profile", {
          browserId: normalizedBrowserId,
          error,
        });
      }
    }
  }
});

ipcMain.handle("paseo:browser:set-workspace-active-browser", (event, rawInput: unknown) => {
  const input = readActiveBrowserInput(rawInput);
  if (input) {
    setWorkspaceActivePaseoBrowserId({ ...input, hostWebContentsId: event.sender.id });
  }
});

ipcMain.handle("paseo:browser:focus", (event, browserId: unknown): boolean => {
  if (typeof browserId !== "string" || browserId.trim().length === 0) {
    return false;
  }
  const contents = getPaseoBrowserWebContentsForHostWindow(browserId, event.sender.id);
  if (!contents) {
    return false;
  }
  contents.focus();
  return true;
});

ipcMain.handle("paseo:browser:open-devtools", (event, browserId: unknown) => {
  if (typeof browserId !== "string" || browserId.trim().length === 0) {
    const result = {
      ok: false,
      reason: "invalid-browser-id",
      browserId,
      registeredBrowserIds: listRegisteredPaseoBrowserIds(),
    };
    log.warn("[browser-devtools] open-devtools.invalid", result);
    return result;
  }
  const contents = getPaseoBrowserWebContentsForHostWindow(browserId, event.sender.id);
  if (!contents) {
    const result = {
      ok: false,
      reason: "browser-webcontents-not-found",
      browserId,
      registeredBrowserIds: listRegisteredPaseoBrowserIds(),
    };
    log.warn("[browser-devtools] open-devtools.not-found", result);
    return result;
  }
  log.info("[browser-devtools] open-devtools.request", {
    browserId,
    webContentsId: contents.id,
    isDestroyed: contents.isDestroyed(),
    isDevToolsOpened: contents.isDevToolsOpened(),
    registeredBrowserIds: listRegisteredPaseoBrowserIds(),
  });
  contents.openDevTools({ mode: "detach" });
  const result = {
    ok: true,
    reason: "opened",
    browserId,
    webContentsId: contents.id,
    isDevToolsOpened: contents.isDevToolsOpened(),
  };
  log.info("[browser-devtools] open-devtools.done", result);
  return result;
});

ipcMain.handle("paseo:browser:clear-profile", async (_event, rawInput?: unknown) => {
  const options =
    typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)
      ? (rawInput as { slug?: unknown; legacyBrowserIds?: unknown; hostServerIds?: unknown })
      : undefined;
  const slug = typeof options?.slug === "string" ? options.slug : undefined;
  const directories = await listBrowserPartitionDirectories(app.getPath("userData"));
  const legacyDirectories = readLegacyPaseoBrowserIds(options?.legacyBrowserIds).map(
    (browserId) => `paseo-browser-${browserId}`,
  );
  const allDirectories = [...new Set([...directories, ...legacyDirectories])];
  // Host partitions on disk arrive through `directories`.
  const hostPartitions = [
    ...browserProxy.manager.listKnownPartitions(),
    ...readHostBrowserProxyPartitions(options?.hostServerIds),
  ];
  const liveSessions = webContents
    .getAllWebContents()
    .filter((contents) => getPaseoBrowserIdForWebContents(contents) !== null)
    .map((contents) => contents.session);
  const profileSessions = getPaseoBrowserProfileSessions(session, allDirectories, {
    hostPartitions,
    liveSessions,
    slug,
  });
  await clearPaseoBrowserProfile({
    profileSessions,
    listGuests: () =>
      listPaseoBrowserProfileGuests({
        profileSessions,
        webContents: webContents.getAllWebContents(),
      }),
    logReloadError: (webContentsId, error) => {
      log.warn("[browser-profile] failed to reload guest", { webContentsId, error });
    },
  });
});

const browserCapture = createBrowserCaptureService<Electron.NativeImage>({
  findGuest: getPaseoBrowserWebContentsForHostWindow,
  decodeImage: (dataUrl) => nativeImage.createFromDataURL(dataUrl),
  clipboard: {
    write: async ({ text, image }) => {
      const items: Record<string, string | Blob> = {};
      if (text) items["text/plain"] = text;
      if (image) {
        const png = image.toPNG();
        const bytes = new Uint8Array(png.byteLength);
        bytes.set(png);
        items["image/png"] = new Blob([bytes], { type: "image/png" });
      }
      await clipboard.write([new ClipboardItem(items)]);
    },
  },
  warn: (event, details) => log.warn(`[browser-capture] ${event}`, details),
});

ipcMain.handle("paseo:browser:capture-element", (event, browserId: unknown, rect: unknown) =>
  browserCapture.capture({ browserId, hostWebContentsId: event.sender.id, rect }),
);

ipcMain.handle("paseo:browser:copy-element", (_event, payload: unknown) =>
  browserCapture.copy(payload),
);

// --- Browser downloads + Basic Auth (per-partition session handlers) ---

// Partition string per Electron session, captured in will-attach-webview so
// did-attach can bind the guest's login handler to its partition.
const browserPartitionBySession = new WeakMap<object, string>();

function sendToBrowserHostWindow(
  browserId: string | null,
  channel: string,
  payload: unknown,
): boolean {
  if (!browserId) {
    // Never broadcast download names/paths to every window: without an
    // owning browser the event is dropped (panes recover state from the
    // list snapshot on mount).
    return false;
  }
  const guest = webContents
    .getAllWebContents()
    .find(
      (contents) =>
        !contents.isDestroyed() && getPaseoBrowserIdForWebContents(contents) === browserId,
    );
  const host = (guest as Electron.WebContents | undefined)?.hostWebContents;
  if (host && !host.isDestroyed()) {
    host.send(channel, payload);
    return true;
  }
  return false;
}

function sendBrowserDownloadEvent(
  payload: BrowserDownloadEventPayload,
  hostWebContentsId?: number | null,
): void {
  // Prefer the host captured from the guest at will-download time; fall
  // back to the registry lookup by browserId. Never broadcast.
  const host = hostWebContentsId ? webContents.fromId(hostWebContentsId) : null;
  if (host && !host.isDestroyed()) {
    host.send("paseo:event:browser-download-state", payload);
    return;
  }
  sendToBrowserHostWindow(payload.browserId, "paseo:event:browser-download-state", payload);
}

const browserDownloads = new BrowserDownloadManager({
  getDefaultDownloadsDir: () => app.getPath("downloads"),
  settingsStore: createFileBrowserDownloadSettingsStore(app.getPath("userData")),
  resolveBrowserId: (contents) => getPaseoBrowserIdForWebContents(contents),
  resolveWindow: (contents) => {
    const host = contents.hostWebContents;
    return (
      (host ? BrowserWindow.fromWebContents(host) : null) ?? BrowserWindow.fromWebContents(contents)
    );
  },
  showSaveDialogSync: ({ window, defaultPath }) =>
    window
      ? dialog.showSaveDialogSync(window, { defaultPath })
      : dialog.showSaveDialogSync({ defaultPath }),
  resolveHostWebContentsId: (contents) => contents.hostWebContents?.id ?? null,
  emit: sendBrowserDownloadEvent,
  shell: {
    openPath: (target) => shell.openPath(target),
    showItemInFolder: (target) => shell.showItemInFolder(target),
  },
});
void browserDownloads.loadSettings();

const browserBasicAuth = new BrowserBasicAuthHandler({
  resolveBinding: (contents) => {
    if (contents.id <= 0) {
      return null;
    }
    const guest = webContents.fromId(contents.id);
    if (!guest || guest.isDestroyed()) {
      return null;
    }
    const browserId = getPaseoBrowserIdForWebContents(guest);
    const registration = getPaseoBrowserWebviewRegistry().getRegistrationForWebContents(
      contents.id,
    );
    if (browserId && registration) {
      return { browserId, hostWebContentsId: registration.hostWebContentsId };
    }
    return null;
  },
  pushChallenge: (hostWebContentsId, payload) => {
    const host = webContents.fromId(hostWebContentsId);
    if (!host || host.isDestroyed()) {
      return false;
    }
    host.send("paseo:event:browser-auth-challenge", payload);
    return true;
  },
  notifyOutcome: (hostWebContentsId, payload) => {
    const host = webContents.fromId(hostWebContentsId);
    if (host && !host.isDestroyed()) {
      host.send("paseo:event:browser-auth-outcome", payload);
    }
  },
});

ipcMain.handle("paseo:browser-download:list", () => browserDownloads.listDownloads());

ipcMain.handle("paseo:browser-download:get-settings", () => ({
  ...browserDownloads.getSettings(),
  defaultFolderPath: app.getPath("downloads"),
}));

ipcMain.handle("paseo:browser-download:set-settings", async (_event, rawInput: unknown) => {
  const input = readBrowserDownloadSettingsInput(rawInput);
  if (!input) {
    return { ok: false, code: "invalid" };
  }
  const ok = await browserDownloads.setSettings(input);
  return { ok, code: ok ? "saved" : "io" };
});

ipcMain.handle("paseo:browser-download:pick-folder", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const current = browserDownloads.getSettings().folderPath ?? app.getPath("downloads");
  const result = win
    ? await dialog.showOpenDialog(win, {
        properties: ["openDirectory", "createDirectory"],
        defaultPath: current,
      })
    : await dialog.showOpenDialog({
        properties: ["openDirectory", "createDirectory"],
        defaultPath: current,
      });
  if (result.canceled || result.filePaths.length === 0) {
    return { ok: false, code: "cancelled", folderPath: null };
  }
  const folderPath = result.filePaths[0] ?? null;
  if (!folderPath) {
    return { ok: false, code: "cancelled", folderPath: null };
  }
  try {
    if (!statSync(folderPath).isDirectory()) {
      return { ok: false, code: "invalid_folder", folderPath: null };
    }
  } catch {
    return { ok: false, code: "invalid_folder", folderPath: null };
  }
  const ok = await browserDownloads.setSettings({
    folderPath,
    askWhere: browserDownloads.getSettings().askWhere,
  });
  return { ok, code: ok ? "saved" : "io", folderPath: ok ? folderPath : null };
});

ipcMain.handle("paseo:browser-download:act", async (_event, rawInput: unknown) => {
  const input = readBrowserDownloadActionInput(rawInput);
  if (!input) {
    return { ok: false, code: "invalid" };
  }
  // Open/show resolve the path from the manager registry in main; the
  // renderer-supplied id can never steer shell to an arbitrary path.
  return browserDownloads.act(input);
});

ipcMain.handle("paseo:browser-auth:reply", (event, rawInput: unknown) => {
  // Sender binding is enforced inside the handler by host webContents id;
  // unknown/stale challenges are dropped, never applied to another tab.
  return browserBasicAuth.reply(rawInput, event.sender.id);
});

protocol.registerSchemesAsPrivileged([APP_PRIVILEGED_SCHEME]);

// ---------------------------------------------------------------------------
// Window creation
// ---------------------------------------------------------------------------

function getPreloadPath(): string {
  return path.join(__dirname, "preload.js");
}

function getBrowserKeyboardPreloadPath(): string {
  return path.join(__dirname, "features", "browser-keyboard", "guest-preload.js");
}

function getAppDistDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "app-dist");
  }

  return path.resolve(__dirname, "../../app/dist");
}

function getWindowIconCandidates(): string[] {
  if (app.isPackaged) {
    if (process.platform === "win32") {
      return [
        path.join(process.resourcesPath, "icon.ico"),
        path.join(process.resourcesPath, "icon.png"),
      ];
    }
    return [path.join(process.resourcesPath, "icon.png")];
  }
  if (process.platform === "win32") {
    return [
      path.resolve(__dirname, "../assets/icon-dev.png"),
      path.resolve(__dirname, "../assets/icon.ico"),
      path.resolve(__dirname, "../assets/icon.png"),
    ];
  }
  return [
    path.resolve(__dirname, "../assets/icon-dev.png"),
    path.resolve(__dirname, "../assets/icon.png"),
  ];
}

function getWindowIconPath(): string | null {
  const candidates = getWindowIconCandidates();
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function getDevBuildLabel(): string | null {
  if (app.isPackaged) {
    return null;
  }
  return process.env.EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL?.trim() || null;
}

let cachedEffectiveIconPath: string | null = null;

async function getEffectiveAppIconPath(): Promise<string | null> {
  if (cachedEffectiveIconPath !== null) {
    return cachedEffectiveIconPath;
  }
  const baseIconPath = getWindowIconPath();
  if (app.isPackaged || !baseIconPath) {
    cachedEffectiveIconPath = baseIconPath;
    return baseIconPath;
  }
  const devLabel = getDevBuildLabel();
  cachedEffectiveIconPath = await resolveAppIconPath({
    isPackaged: false,
    baseIconPath,
    devLabel,
    cacheDir: app.getPath("userData"),
  });
  return cachedEffectiveIconPath;
}

async function applyAppIcon(): Promise<void> {
  // Packaged apps keep the bundle icon and its macOS system appearance.
  if (app.isPackaged || process.platform !== "darwin") {
    return;
  }

  const iconPath = await getEffectiveAppIconPath();
  if (!iconPath) {
    return;
  }

  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    return;
  }

  app.dock?.setIcon(icon);
}

// Work areas with the primary display first, so window-state clamping treats
// it as the fallback. getAllDisplays() order is not guaranteed to lead with it.
function getWorkAreasPrimaryFirst(): Electron.Rectangle[] {
  const primary = screen.getPrimaryDisplay();
  const others = screen.getAllDisplays().filter((display) => display.id !== primary.id);
  return [primary, ...others].map((display) => display.workArea);
}

function resolveDesktopOsVersion(): string | undefined {
  if (process.platform === "linux") {
    try {
      const content = readFileSync("/etc/os-release", "utf8");
      const match = content.match(/^PRETTY_NAME=(?:"([^"\n]+)"|'([^'\n]+)'|([^\n]+))$/m);
      const prettyName = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
      if (prettyName) {
        return prettyName.slice(0, 48);
      }
    } catch {
      // Fall through to Electron's process.getSystemVersion() when /etc/os-release is unavailable.
    }
  }
  const systemVersion =
    typeof process.getSystemVersion === "function" ? process.getSystemVersion().trim() : "";
  return systemVersion ? systemVersion.slice(0, 48) : undefined;
}

const browserHostComputerName =
  hostname()
    .replace(/\.local$/i, "")
    .trim()
    .slice(0, 120) || "Desktop";
const desktopOsVersion = resolveDesktopOsVersion();
const browserHostSessionCode = randomBytes(3).toString("hex").toUpperCase();
let browserHostWindowNumber = 0;
const ownedDesktopWindows = createOwnedWindowRegistry<BrowserWindow>({
  webContentsId: (win) => win.webContents.id,
  isDestroyed: (win) => win.isDestroyed(),
});

async function createWindow(
  options: {
    initialRoute?: string | null;
    restoreWindowState?: boolean;
    onCreated?: (webContentsId: number) => void;
    onClosed?: (webContentsId: number) => void;
  } = {},
): Promise<BrowserWindow> {
  const iconPath = await getEffectiveAppIconPath();
  const startupChrome = startupChromeStore.load(nativeTheme.shouldUseDarkColors);
  if (nativeTheme.themeSource !== startupChrome.themeSource) {
    nativeTheme.themeSource = startupChrome.themeSource;
  }

  // Only the first window of a session restores and persists saved geometry.
  // Additional windows (⌘N, second-instance, "Open in new window") open at the
  // default size and let the OS cascade them, so they neither stack on top of
  // the restored window nor fight over the single window-state store.
  const restoreWindowState = options.restoreWindowState ?? false;
  const windowStateStore = restoreWindowState
    ? createWindowStateStore({ userDataPath: app.getPath("userData") })
    : null;
  const savedWindowState = windowStateStore ? await windowStateStore.load() : null;
  const restoredWindowState = savedWindowState
    ? clampWindowStateToWorkAreas(savedWindowState, getWorkAreasPrimaryFirst())
    : null;

  const title = devWorktreeName ? `${APP_NAME} (${devWorktreeName})` : APP_NAME;
  const browserHostLabel = `${browserHostComputerName} · Window ${++browserHostWindowNumber} (${browserHostSessionCode})`;
  const mainWindow = new BrowserWindow({
    title,
    ...resolveWindowBounds(restoredWindowState),
    show: false,
    backgroundColor: startupChrome.backgroundColor,
    ...(iconPath ? { icon: iconPath } : {}),
    ...getMainWindowChromeOptions({
      mode: DESKTOP_WINDOW_CHROME_MODE,
    }),
    webPreferences: {
      preload: getPreloadPath(),
      additionalArguments: [
        windowChromeModeArgument(DESKTOP_WINDOW_CHROME_MODE),
        `--paseo-device-name=${browserHostComputerName}`,
        ...(desktopOsVersion ? [`--paseo-os-version=${desktopOsVersion}`] : []),
        `--paseo-browser-host-label=${browserHostLabel}`,
        `--paseo-browser-host-instance-id=${randomUUID()}`,
      ],
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });
  applyDesktopWindowChromeMode({ win: mainWindow, mode: DESKTOP_WINDOW_CHROME_MODE });

  const webContentsId = mainWindow.webContents.id;
  ownedDesktopWindows.add(mainWindow);
  desktopAttachments.registerWindow(webContentsId);
  registerTransportWindow(mainWindow.webContents);
  registerOutputMuteWindow(mainWindow.webContents, outputMute);
  options.onCreated?.(webContentsId);
  mainWindow.webContents.on("did-start-navigation", (_event, url, isSameDocument, isMainFrame) => {
    if (
      isMainFrame &&
      !isSameDocument &&
      APP_TRUSTED_ORIGIN !== null &&
      extractOrigin(url) === APP_TRUSTED_ORIGIN
    ) {
      internalNavigationInbox.windowLoading(webContentsId);
      desktopAttachments.windowLoading(webContentsId);
    }
  });
  mainWindow.webContents.once("destroyed", () => {
    desktopAttachments.unregisterWindow(webContentsId);
  });
  mainWindow.on("closed", () => {
    ownedDesktopWindows.remove(webContentsId);
    options.onClosed?.(webContentsId);
    internalNavigationInbox.removeWindow(webContentsId);
    desktopAttachments.unregisterWindow(webContentsId);
    unregisterPaseoBrowserHost(webContentsId);
    browserKeyboard.detachHost(webContentsId);
  });

  if (devWorktreeName) {
    app.dock?.setBadge(devWorktreeName);
  }

  if (restoredWindowState?.isMaximized) {
    mainWindow.maximize();
  }

  setupDarwinCompositorWatchdog(mainWindow);
  reloadWhenRendererExits(mainWindow);
  setupWindowResizeEvents(mainWindow);
  if (windowStateStore) {
    setupWindowStatePersistence(mainWindow, windowStateStore);
  }
  setupDefaultContextMenu(mainWindow, {
    onOpenLink: (url) => {
      void externalUrlOpener.open(url, { parentWindow: mainWindow }).catch((error) => {
        log.warn("[window] failed to open context menu link", error);
      });
    },
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    externalUrlOpener.handleWillNavigate(
      event,
      url,
      (error) => {
        log.warn("[window] failed to open navigation link", error);
      },
      { parentWindow: mainWindow },
    );
  });
  mainWindow.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) {
      return;
    }
    try {
      const frameProtocol = new URL(event.url).protocol.toLowerCase();
      if (frameProtocol === `${APP_SCHEME}:` || frameProtocol === "file:") {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
  });
  mainWindow.webContents.setWindowOpenHandler((details) =>
    externalUrlOpener.handleWindowOpen(
      details,
      (error) => {
        log.warn("[window] failed to open external link", error);
      },
      { parentWindow: mainWindow },
    ),
  );
  mainWindow.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    if (
      !isPaseoBrowserWebviewAttach({
        src: params.src,
        partition: params.partition,
        isAllowedHostPartition: (partition) =>
          browserProxy.manager.isAllowedHostPartition(partition),
      })
    ) {
      event.preventDefault();
      return;
    }
    if (params.partition) {
      const partitionSession = session.fromPartition(params.partition);
      browserPartitionBySession.set(partitionSession, params.partition);
      installBrowserWebviewSessionPermissions(partitionSession);
      installBrowserDownloads(partitionSession, params.partition, browserDownloads);
      // Electron 44: Session has no `login` event. Basic Auth is bound per
      // guest WebContents in did-attach-webview below.
    }
    webPreferences.nodeIntegration = false;
    // The sandboxed keyboard preload must run in every frame so focused iframes keep
    // the same page-first shortcut boundary. Node integration remains disabled.
    webPreferences.nodeIntegrationInSubFrames = true;
    webPreferences.nodeIntegrationInWorker = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.webviewTag = false;
    webPreferences.allowRunningInsecureContent = false;
    delete webPreferences.preload;
    delete params.preload;
    delete (webPreferences as { preloadURL?: string }).preloadURL;
    delete (params as { preloadURL?: string }).preloadURL;
    webPreferences.preload = getBrowserKeyboardPreloadPath();
  });
  mainWindow.webContents.on("did-attach-webview", (_event, contents) => {
    const guestPartition = browserPartitionBySession.get(contents.session);
    if (guestPartition) {
      installBrowserBasicAuthOnWebContents(contents as never, browserBasicAuth, guestPartition);
    }
    applyProxiedWebContentsPolicy(contents, browserProxy.manager);
    preparePaseoBrowserWebContents(contents);
    contents.once("destroyed", () => {
      pendingBrowserWindowOpenRequests.delete(contents.id);
    });
    installBrowserWindowOpenHandler({
      contents,
      sourceContents: contents,
      mainWindow,
    });
    contents.on("context-menu", (_contextMenuEvent, params) => {
      showBrowserWebviewContextMenu(mainWindow, contents, params);
    });
    registerBrowserWebviewNavigationGuards(contents);
  });

  showWindowWhenReady(mainWindow, {
    showOnLoad: process.platform === "linux",
  });

  if (!app.isPackaged) {
    const { loadReactDevTools } = await import("./features/react-devtools.js");
    await loadReactDevTools();
    const initialUrl = options.initialRoute
      ? new URL(options.initialRoute, `${DEV_SERVER_URL}/`).toString()
      : DEV_SERVER_URL;
    await mainWindow.loadURL(initialUrl);
    return mainWindow;
  }

  await mainWindow.loadURL(`${APP_SCHEME}://app${options.initialRoute ?? "/"}`);
  return mainWindow;
}

function ownedDesktopWindow(win: BrowserWindow): OwnedDesktopWindow<PaseoInternalLinkTarget> {
  return {
    webContentsId: win.webContents.id,
    isDestroyed: () => win.isDestroyed(),
    isVisible: () => win.isVisible(),
    isMinimized: () => win.isMinimized(),
    restore: () => win.restore(),
    show: () => win.show(),
    focus: () => win.focus(),
    sendNavigation: (target) => win.webContents.send("paseo:event:open-agent", target),
  };
}

desktopWindowOwner = createDesktopWindowOwner<PaseoInternalLinkTarget>({
  async create(input) {
    const win = await createWindow({
      initialRoute: input.initialRoute,
      restoreWindowState: input.restoreWindowState,
      onCreated: input.onCreated,
      onClosed: input.onClosed,
    });
    return ownedDesktopWindow(win);
  },
  windows: () => ownedDesktopWindows.windows().map(ownedDesktopWindow),
  focusedWindow: () => {
    const win = ownedDesktopWindows.focused(BrowserWindow.getFocusedWindow());
    return win ? ownedDesktopWindow(win) : null;
  },
  navigationRoute: buildInternalLinkRoute,
  deliverNavigation: (webContentsId, target) =>
    internalNavigationInbox.deliverOrQueue(webContentsId, target),
});

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

function receiveInternalDeepLink(input: string): void {
  const target = parseInternalLink(input);
  if (!target) {
    return;
  }

  if (bootstrapIsComplete) {
    void desktopWindowOwner
      .openOrFocusNavigation(target)
      .catch((error) => log.error("[window] failed to route internal link", error));
    return;
  }

  pendingInternalNavigation = target;
  void bootstrapComplete.then(() => {
    if (pendingInternalNavigation !== target) {
      return undefined;
    }
    pendingInternalNavigation = null;
    void desktopWindowOwner
      .openOrFocusNavigation(target)
      .catch((error) => log.error("[window] failed to route queued internal link", error));
    return undefined;
  });
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  receiveInternalDeepLink(url);
});

function setupSingleInstanceLock(): boolean {
  if (DISABLE_SINGLE_INSTANCE_LOCK) {
    log.info("[single-instance] disabled by PASEO_DISABLE_SINGLE_INSTANCE_LOCK");
    return true;
  }

  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return false;
  }

  app.on("second-instance", (_event, commandLine) => {
    const internalTarget = parseInternalLinkFromArgv(commandLine);
    if (internalTarget) {
      void bootstrapComplete
        .then(() => desktopWindowOwner.openOrFocusNavigation(internalTarget))
        .catch((error) =>
          log.error("[window] failed to route second-instance internal link", error),
        );
      return;
    }

    log.info("[open-project] second-instance commandLine:", commandLine);
    const openProjectPath = parseOpenProjectPathFromArgv({
      argv: commandLine,
      isDefaultApp: false,
    });
    log.info("[open-project] second-instance openProjectPath:", openProjectPath);
    // Relaunching the app (CLI `paseo [path]`, double-click, etc.) opens a new
    // window rather than focusing the existing one. Wait for bootstrap (not just
    // app.whenReady) so the protocol + IPC handlers exist before the window loads.
    void bootstrapComplete
      .then(() => desktopWindowOwner.openAdditional({ pendingProjectPath: openProjectPath }))
      .catch((error) => {
        log.error("[window] failed to create window from second-instance", error);
      });
  });

  return true;
}

async function runCliPassthroughIfRequested(): Promise<boolean> {
  if (!passthroughCliArgs) {
    return false;
  }

  try {
    const exitCode = await runPassthroughCli(passthroughCliArgs);
    app.exit(exitCode);
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${message}\n`);
    app.exit(1);
  }

  return true;
}

async function bootstrap(): Promise<void> {
  await app.whenReady();
  installAppSessionPermissions(session.defaultSession, {
    trustedOrigin: APP_TRUSTED_ORIGIN,
    externalProtocolPolicy,
    resolveParentWindow: (contents) => BrowserWindow.fromWebContents(contents),
  });

  protocol.handle(
    APP_SCHEME,
    createAppProtocolHandler({
      appDistDir: getAppDistDir(),
      fetchFile: (fileUrl) => net.fetch(fileUrl),
    }),
  );

  await applyAppIcon();
  setupApplicationMenu({
    onNewWindow: () => {
      void desktopWindowOwner.openAdditional().catch((error) => {
        log.error("[window] failed to create window from menu", error);
      });
    },
  });
  ensureNotificationCenterRegistration();
  registerDaemonManager({ attachments: desktopAttachments, outputMute });
  registerWindowManager({
    mode: DESKTOP_WINDOW_CHROME_MODE,
    startupChromeStore,
  });
  registerDialogHandlers();
  registerNotificationHandlers();
  ipcMain.handle("paseo:opener:openUrl", async (event, value: unknown) => {
    await externalUrlOpener.open(value, {
      parentWindow: BrowserWindow.fromWebContents(event.sender),
    });
  });
  ipcMain.handle("paseo:opener:listAllowedProtocols", () =>
    externalProtocolPolicy.listAllowedProtocols(),
  );
  ipcMain.handle("paseo:opener:resetAllowedProtocols", () =>
    externalProtocolPolicy.resetAllowedProtocols(),
  );
  registerEditorTargetHandlers();
  registerBrowserAutomationIpc();
  browserProxy.registerIpc();

  // In-app "Open in new window": opens a window that lands on the given project
  // via the same open-project flow as a CLI launch (no move, no ownership).
  ipcMain.handle("paseo:window:openNew", async (_event, options?: unknown) => {
    const pendingPath =
      options && typeof options === "object" && "pendingOpenProjectPath" in options
        ? (options as { pendingOpenProjectPath?: unknown }).pendingOpenProjectPath
        : null;
    await desktopWindowOwner.openAdditional({
      pendingProjectPath: typeof pendingPath === "string" ? pendingPath : null,
    });
  });

  startupProfilePrune = profileCatalog
    .list()
    .then((profiles) =>
      pruneOrphanedBrowserProfilePartitions(
        app.getPath("userData"),
        new Set(profiles.map((entry) => entry.slug)),
      ),
    )
    .then(
      () => undefined,
      (error) => {
        log.warn("[browser-profile] failed to prune orphaned profile partitions on startup", error);
      },
    );

  // The first window of the session restores and persists saved geometry.
  const initialInternalNavigation = pendingInternalNavigation;
  pendingInternalNavigation = null;
  await desktopWindowOwner.openPrimary({
    initialRoute: initialInternalNavigation
      ? buildInternalLinkRoute(initialInternalNavigation)
      : null,
    pendingProjectPath: pendingOpenProjectPath,
  });
  pendingOpenProjectPath = null;

  // Protocol + IPC handlers and the first window now exist: release any
  // second-instance launches that arrived during cold start.
  bootstrapIsComplete = true;
  resolveBootstrapComplete();

  void import("./features/auto-updater.js")
    .then(({ startAppUpdatePacing }) => startAppUpdatePacing())
    .catch((error) => log.warn("[auto-updater] failed to start update pacing", error));

  if (pendingInternalNavigation) {
    const target = pendingInternalNavigation;
    pendingInternalNavigation = null;
    await desktopWindowOwner.openOrFocusNavigation(target);
  }

  app.on("activate", () => {
    void desktopWindowOwner.restoreWhenActivated().catch((error) => {
      console.error("Failed to restore a desktop window after activation", error);
    });
  });
}

void runDesktopStartup({
  hasPendingGuiLaunchRequest,
  runCliPassthroughIfRequested,
  startLoginShellEnv: loginShellEnv.start,
  acquireSingleInstance: setupSingleInstanceLock,
  prestartManagedDaemon,
  bootstrapGui: bootstrap,
}).catch((error) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`${message}\n`);
  loginShellEnv.cancel();
  process.exit(1);
});

function showDaemonShutdownDialog(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send("paseo:event:quitting", {});
  }
}

const quitLifecycle = createQuitLifecycle({
  app,
  cancelLoginShellEnvRead: loginShellEnv.cancel,
  closeTransportSessions: () => {
    closeAllTransportSessions();
    void browserProxy.dispose().catch((error) => {
      log.warn("[browser-proxy] failed to dispose browser proxies on quit", error);
    });
  },
  restoreOutputMute: () => outputMute.restoreAll(),
  stopDesktopManagedDaemonIfNeeded: () =>
    stopDesktopManagedDaemonOnQuitIfNeeded({
      settingsStore: getDesktopSettingsStore(),
      isDaemonStarting: isDesktopDaemonStarting,
      endDaemonStarts: endDesktopDaemonStarts,
      isDesktopManagedDaemonRunning: isDesktopManagedDaemonRunningSync,
      stopDaemon: () => stopDesktopDaemonViaCli("quit"),
      showShutdownFeedback: showDaemonShutdownDialog,
    }),
  installAppUpdateOnQuit: async (signal) => {
    let releaseChannel: AppReleaseChannel = "stable";
    try {
      releaseChannel = (await getDesktopSettingsStore().get()).releaseChannel;
    } catch (error) {
      log.warn(
        "[auto-updater] Failed to read desktop settings on quit, defaulting to stable:",
        error,
      );
    }
    const { installAppUpdateOnQuit } = await import("./features/auto-updater.js");
    return installAppUpdateOnQuit({
      currentVersion: app.getVersion(),
      releaseChannel,
      signal,
    });
  },
  createUpdateDeadlineSignal: () => AbortSignal.timeout(UPDATE_QUIT_DEADLINE_MS),
  onStopError: (error) => {
    log.error("[desktop daemon] failed to stop managed daemon on quit", error);
  },
  onUpdateError: (error) => {
    log.error("[auto-updater] failed to validate downloaded update on quit", error);
  },
});

// electron-updater forwards this event through Electron's built-in autoUpdater.
electronAutoUpdater.on("before-quit-for-update", () => {
  log.info("[auto-updater] before-quit-for-update", { currentVersion: app.getVersion() });
  quitLifecycle.handleBeforeQuitForUpdate();
});
app.on("before-quit", quitLifecycle.handleBeforeQuit);
registerExternalQuitSignals({ signals: process, quit: () => app.quit() });

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
