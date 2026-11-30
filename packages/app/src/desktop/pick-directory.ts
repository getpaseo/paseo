import { getDesktopHost, type DesktopDialogBridge } from "./host";

export interface PickDirectoryOptions {
  dialog?: DesktopDialogBridge | null;
  defaultPath?: string;
}

export async function pickDirectory(options: PickDirectoryOptions = {}): Promise<string | null> {
  const dialog = options.dialog === undefined ? (getDesktopHost()?.dialog ?? null) : options.dialog;
  const open = dialog?.open;
  if (typeof open !== "function") {
    throw new Error("Desktop dialog open() is unavailable in this environment.");
  }

  const defaultPath = options.defaultPath?.trim();
  const selection = await open({
    directory: true,
    multiple: false,
    createDirectory: true,
    ...(defaultPath ? { defaultPath } : {}),
  });
  if (selection === null) {
    return null;
  }
  if (typeof selection === "string") {
    return selection;
  }

  throw new Error("Unexpected directory picker response.");
}
