import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { app, Menu, BrowserWindow, ipcMain, webContents } from "electron";
import { getActivePaseoBrowserWebContentsForHostWindow } from "./browser-webviews/index.js";

interface ShowContextMenuInput {
  kind?: "terminal";
  hasSelection?: boolean;
}

interface ApplicationMenuOptions {
  onNewWindow: () => void;
}

function withBrowserWindow(
  callback: (win: BrowserWindow) => void,
): (_item: Electron.MenuItem, baseWin: Electron.BaseWindow | undefined) => void {
  return (_item, baseWin) => {
    const win = baseWin instanceof BrowserWindow ? baseWin : BrowserWindow.getFocusedWindow();
    if (win) callback(win);
  };
}

interface ReloadableWebContents {
  isLoadingMainFrame(): boolean;
  stop(): void;
  reload(): void;
  reloadIgnoringCache(): void;
}

interface ReloadableWindow {
  webContents: ReloadableWebContents & { id: number };
}

interface ReloadActiveBrowserOrWindowInput {
  win: ReloadableWindow;
  getActiveBrowserContentsForHostWindow: (
    hostWebContentsId: number,
  ) => ReloadableWebContents | null;
  ignoreCache?: boolean;
}

export function reloadActiveBrowserOrWindow({
  win,
  getActiveBrowserContentsForHostWindow,
  ignoreCache = false,
}: ReloadActiveBrowserOrWindowInput): void {
  const browserContents = getActiveBrowserContentsForHostWindow(win.webContents.id);
  if (browserContents) {
    if (ignoreCache) {
      browserContents.reloadIgnoringCache();
      return;
    }
    if (browserContents.isLoadingMainFrame()) {
      browserContents.stop();
      return;
    }
    browserContents.reload();
    return;
  }

  if (ignoreCache) {
    win.webContents.reloadIgnoringCache();
    return;
  }
  win.webContents.reload();
}

type EditCommand = "undo" | "redo";

interface EditCommandContents {
  id: number;
  undo(): void;
  redo(): void;
}

interface RunEditCommandInput {
  hostContents: EditCommandContents;
  focusedContents: EditCommandContents | null;
  command: EditCommand;
  /** Resolves with whether an editor in the app took the command. */
  askApp: (command: EditCommand) => Promise<boolean>;
}

/**
 * Undo and Redo belong to the editor that has focus. The app's rich editors keep their history in
 * the page, which Chromium's edit commands do not track, so the app gets the first try. Anything
 * it does not take, such as text fields, embedded frames and browser pages, keeps Chromium's own.
 */
export async function runEditCommand({
  hostContents,
  focusedContents,
  command,
  askApp,
}: RunEditCommandInput): Promise<void> {
  if (focusedContents && focusedContents.id !== hostContents.id) {
    focusedContents[command]();
    return;
  }
  if (await askApp(command)) return;
  hostContents[command]();
}

const EDIT_COMMAND_REPLY_TIMEOUT_MS = 1_000;
const pendingEditCommands = new Map<string, (handled: boolean) => void>();

async function askAppToRunEditCommand(
  hostContents: Electron.WebContents,
  command: EditCommand,
): Promise<boolean> {
  const requestId = randomUUID();
  const reply = new Promise<boolean>((resolve) => {
    pendingEditCommands.set(requestId, resolve);
  });
  // A page that never answers gets Chromium's command, as if no editor had taken it.
  const silence = setTimeout(EDIT_COMMAND_REPLY_TIMEOUT_MS).then(() => false);
  try {
    hostContents.send("paseo:event:edit-command", { command, requestId });
    return await Promise.race([reply, silence]);
  } finally {
    pendingEditCommands.delete(requestId);
  }
}

function editCommandItem(
  command: EditCommand,
  label: string,
  accelerator: string,
): Electron.MenuItemConstructorOptions {
  return {
    label,
    accelerator,
    click: withBrowserWindow((win) => {
      void runEditCommand({
        hostContents: win.webContents,
        focusedContents: webContents.getFocusedWebContents() ?? null,
        command,
        askApp: (askedCommand) => askAppToRunEditCommand(win.webContents, askedCommand),
      }).catch((error: unknown) => {
        console.error("[menu] Could not run the Edit command", error);
      });
    }),
  };
}

/**
 * The first accelerator is the visible menu item; the rest are hidden duplicates that register
 * alternate keys for the same zoom action (a dedicated plus key, the numeric keypad).
 */
function zoomMenuItems(
  label: string,
  accelerators: [primary: string, ...alternates: string[]],
  enabled: boolean,
  applyZoom: (contents: Electron.WebContents) => void,
): Electron.MenuItemConstructorOptions[] {
  const click = withBrowserWindow((win) => {
    applyZoom(win.webContents);
  });
  return accelerators.map((accelerator, index) => ({
    label,
    accelerator,
    enabled,
    visible: index === 0,
    click,
  }));
}

export function buildApplicationMenuTemplate(
  options: ApplicationMenuOptions,
  capturing: boolean,
): Electron.MenuItemConstructorOptions[] {
  const isMac = process.platform === "darwin";
  const zoomEnabled = !capturing;
  const closeWindowItem: Electron.MenuItemConstructorOptions = { role: "close" };
  if (!isMac) {
    // Electron's Close role defaults to Ctrl+W, which Paseo uses to close tabs.
    closeWindowItem.accelerator = "";
    closeWindowItem.registerAccelerator = false;
  }

  return [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "New Window",
          accelerator: "CmdOrCtrl+Shift+N",
          click: () => {
            options.onNewWindow();
          },
        },
      ],
    },
    {
      label: "Edit",
      submenu: [
        editCommandItem("undo", "Undo", "CmdOrCtrl+Z"),
        editCommandItem("redo", "Redo", isMac ? "Shift+CmdOrCtrl+Z" : "CmdOrCtrl+Y"),
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        ...zoomMenuItems(
          "Zoom In",
          ["CmdOrCtrl+=", "CmdOrCtrl+Plus", "CmdOrCtrl+numadd"],
          zoomEnabled,
          (contents) => {
            contents.setZoomLevel(contents.getZoomLevel() + 0.5);
          },
        ),
        ...zoomMenuItems(
          "Zoom Out",
          ["CmdOrCtrl+-", "CmdOrCtrl+numsub"],
          zoomEnabled,
          (contents) => {
            contents.setZoomLevel(contents.getZoomLevel() - 0.5);
          },
        ),
        ...zoomMenuItems(
          "Actual Size",
          ["CmdOrCtrl+0", "CmdOrCtrl+num0"],
          zoomEnabled,
          (contents) => {
            contents.setZoomLevel(0);
          },
        ),
        { type: "separator" },
        {
          label: "Reload",
          accelerator: "CmdOrCtrl+R",
          click: withBrowserWindow((win) => {
            reloadActiveBrowserOrWindow({
              win,
              getActiveBrowserContentsForHostWindow: getActivePaseoBrowserWebContentsForHostWindow,
            });
          }),
        },
        {
          label: "Force Reload",
          accelerator: "CmdOrCtrl+Shift+R",
          click: withBrowserWindow((win) => {
            reloadActiveBrowserOrWindow({
              win,
              getActiveBrowserContentsForHostWindow: getActivePaseoBrowserWebContentsForHostWindow,
              ignoreCache: true,
            });
          }),
        },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(isMac
          ? [{ type: "separator" as const }, { role: "front" as const }]
          : [closeWindowItem]),
      ],
    },
  ];
}

let applicationMenuOptions: ApplicationMenuOptions | null = null;
let capturingShortcut = false;

function rebuildApplicationMenu(): void {
  if (!applicationMenuOptions) return;
  const menu = Menu.buildFromTemplate(
    buildApplicationMenuTemplate(applicationMenuOptions, capturingShortcut),
  );
  Menu.setApplicationMenu(menu);
}

export function setupApplicationMenu(options: ApplicationMenuOptions): void {
  applicationMenuOptions = options;
  rebuildApplicationMenu();

  ipcMain.handle("paseo:menu:showContextMenu", (event, input?: ShowContextMenuInput) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) {
      return;
    }

    if (input?.kind !== "terminal") {
      return;
    }

    const contextMenu = Menu.buildFromTemplate([
      {
        label: "Copy",
        role: "copy",
        enabled: input.hasSelection === true,
      },
      {
        label: "Paste",
        role: "paste",
      },
      {
        type: "separator",
      },
      {
        label: "Select All",
        role: "selectAll",
      },
    ]);

    contextMenu.popup({ window: win });
  });

  ipcMain.handle(
    "paseo:menu:edit-command-handled",
    (_event, input?: { requestId?: string; handled?: boolean }) => {
      if (input?.requestId) pendingEditCommands.get(input.requestId)?.(input.handled === true);
    },
  );

  // Disable the zoom accelerators while capturing a shortcut so combos like
  // Cmd+- / Cmd+= reach the renderer instead of zooming the window.
  ipcMain.handle("paseo:menu:set-capturing-shortcut", (_event, capturing?: boolean) => {
    capturingShortcut = capturing === true;
    rebuildApplicationMenu();
  });

  // If the renderer reloads mid-capture (e.g. Cmd+R) the renderer-side effect
  // never gets to send `false`, so reset the flag from the main process when a
  // main window finishes loading. Workspace browser webviews are not
  // BrowserWindows, so they don't trigger this.
  app.on("browser-window-created", (_event, win) => {
    win.webContents.on("did-finish-load", () => {
      if (!capturingShortcut) return;
      capturingShortcut = false;
      rebuildApplicationMenu();
    });
  });
}
