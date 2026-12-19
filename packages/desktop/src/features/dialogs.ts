import { dialog, ipcMain, BrowserWindow, type WebContents } from "electron";
import type {
  ExternalProtocolPromptRequest,
  ExternalProtocolPromptResult,
} from "./external-protocol-policy.js";

interface AskOptions {
  title?: string;
  okLabel?: string;
  cancelLabel?: string;
  kind?: "info" | "warning" | "error";
}

interface AskWithCheckboxOptions extends AskOptions {
  checkboxLabel: string;
  checkboxChecked?: boolean;
}

interface OpenOptions {
  title?: string;
  defaultPath?: string;
  directory?: boolean;
  createDirectory?: boolean;
  multiple?: boolean;
  filters?: Array<{ name: string; extensions: string[] }>;
}

function resolveDialogType(kind: AskOptions["kind"]): "warning" | "error" | "question" {
  if (kind === "warning") return "warning";
  if (kind === "error") return "error";
  return "question";
}

export async function showExternalProtocolPrompt({
  protocol,
  url,
  parentWindow,
}: ExternalProtocolPromptRequest): Promise<ExternalProtocolPromptResult> {
  const win =
    parentWindow && !parentWindow.isDestroyed()
      ? parentWindow
      : (BrowserWindow.getFocusedWindow() ??
        BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed()) ??
        null);
  const options: Electron.MessageBoxOptions = {
    type: "question",
    title: "Open External Link",
    message: `Open "${protocol}" link in an external application?`,
    detail: url,
    buttons: ["Cancel", "Open"],
    defaultId: 0,
    cancelId: 0,
    checkboxLabel: `Always allow ${protocol} links`,
    checkboxChecked: false,
  };
  const result = win
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options);
  return {
    allowed: result.response === 1,
    alwaysAllow: result.response === 1 && result.checkboxChecked,
  };
}

/**
 * Asks the user to approve localhost access for a browser origin in its owning window.
 * Electron's permission checks need the user's decision synchronously.
 */
export function showBrowserLoopbackPrompt(contents: WebContents, origin: string): boolean {
  const parent = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents);

  if (!parent || parent.isDestroyed()) {
    return false;
  }

  const response = dialog.showMessageBoxSync(parent, {
    type: "question",
    title: "Local App Access",
    message: `${origin} wants to access other apps and services on this device`,
    detail: "Your choice applies to this browser profile until you clear its data or quit Paseo.",
    buttons: ["Block for This Session", "Allow for This Session"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });

  return response === 1;
}

export function registerDialogHandlers(): void {
  ipcMain.handle("paseo:dialog:ask", async (event, message: string, options?: AskOptions) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showMessageBox(win ?? BrowserWindow.getFocusedWindow()!, {
      type: resolveDialogType(options?.kind),
      title: options?.title ?? "Confirm",
      message,
      buttons: [options?.cancelLabel ?? "Cancel", options?.okLabel ?? "OK"],
      defaultId: 1,
      cancelId: 0,
    });
    return result.response === 1;
  });

  ipcMain.handle(
    "paseo:dialog:askWithCheckbox",
    async (event, message: string, options: AskWithCheckboxOptions) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const result = await dialog.showMessageBox(win ?? BrowserWindow.getFocusedWindow()!, {
        type: resolveDialogType(options.kind),
        title: options.title ?? "Confirm",
        message,
        buttons: [options.cancelLabel ?? "Cancel", options.okLabel ?? "OK"],
        defaultId: 1,
        cancelId: 0,
        checkboxLabel: options.checkboxLabel,
        checkboxChecked: options.checkboxChecked ?? false,
      });
      return {
        confirmed: result.response === 1,
        dontAskAgain: result.checkboxChecked,
      };
    },
  );

  ipcMain.handle("paseo:dialog:open", async (event, options?: OpenOptions) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const properties: Electron.OpenDialogOptions["properties"] = [];
    if (options?.directory) properties.push("openDirectory");
    if (options?.createDirectory) properties.push("createDirectory");
    if (options?.multiple) properties.push("multiSelections");
    if (!options?.directory) properties.push("openFile");

    const result = await dialog.showOpenDialog(win ?? BrowserWindow.getFocusedWindow()!, {
      title: options?.title,
      defaultPath: options?.defaultPath,
      properties,
      filters: options?.filters,
    });

    if (result.canceled) return null;
    return options?.multiple ? result.filePaths : (result.filePaths[0] ?? null);
  });
}
