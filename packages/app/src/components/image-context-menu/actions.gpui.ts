interface GpuiClipboardModule {
  Clipboard: {
    setImageFromUri(uri: string): Promise<void>;
    saveImageFromUri(uri: string, suggestedName?: string | null): Promise<string | null>;
  };
}

function getGpuiClipboard(): GpuiClipboardModule["Clipboard"] {
  // Only the GPUI Metro build installs `@react-native-gpui/core`.
  const desktop = require("@react-native-gpui/core/desktop") as Partial<GpuiClipboardModule>;
  if (!desktop.Clipboard) {
    throw new Error("GPUI Clipboard module is unavailable");
  }
  return desktop.Clipboard;
}

export const supportsImageContextMenu = true;

export function copyImageFromUri(uri: string): Promise<void> {
  return getGpuiClipboard().setImageFromUri(uri);
}

export function saveImageFromUri(
  uri: string,
  suggestedFileName?: string | null,
): Promise<string | null> {
  return getGpuiClipboard().saveImageFromUri(uri, suggestedFileName ?? null);
}
