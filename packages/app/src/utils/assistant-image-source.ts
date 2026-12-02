import { localFileSourceToPath } from "@/attachments/utils";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";

export type AssistantImageSourceResolution =
  | { kind: "direct"; uri: string }
  | { kind: "file_rpc"; cwd: string; path: string };

const EXTENDED_LOCAL_DRIVE_PATH = /^[\\/]{2}\?[\\/]([A-Za-z]:[\\/].*)$/;
const WINDOWS_UNC_OR_DEVICE_PATH = /^[\\/]{2}/;

function unwrapExtendedLocalWindowsDrivePath(value: string): string | null {
  const match = EXTENDED_LOCAL_DRIVE_PATH.exec(value);
  return match?.[1] ? match[1].replace(/\\/g, "/") : null;
}

function normalizeLocalFileUri(value: string): string | null {
  // Reject host-based file URIs such as file://host/share/x.png and non-triple-slash forms.
  if (!/^file:\/\/\//i.test(value)) {
    return null;
  }
  const filePath = value.slice("file://".length);
  let decoded: string;
  try {
    decoded = decodeURIComponent(filePath);
  } catch {
    decoded = filePath;
  }
  // Reject UNC/device paths smuggled after file:/// (e.g., file:////host/share or file:///\\host\share).
  if (/^\/[\\/]/.test(decoded)) {
    return null;
  }
  const driveMatch = /^\/([A-Za-z]:[\\/].*)$/.exec(decoded);
  if (driveMatch?.[1]) {
    return driveMatch[1].replace(/\\/g, "/");
  }
  return decoded;
}

/**
 * Normalize a local image path or local `file:///` URI while rejecting Windows UNC network
 * shares, remote `file://` host URIs, and Win32 device namespace paths (`\\.\...`, `\\?\...`
 * outside local drives).
 */
export function normalizeLocalImagePath(source: string): string | null {
  const trimmed = source.trim();
  if (!trimmed) {
    return null;
  }

  if (/^file:/i.test(trimmed)) {
    return normalizeLocalFileUri(trimmed);
  }

  const unwrappedDrive = unwrapExtendedLocalWindowsDrivePath(trimmed);
  if (unwrappedDrive) {
    return unwrappedDrive;
  }

  if (WINDOWS_UNC_OR_DEVICE_PATH.test(trimmed)) {
    return null;
  }

  const converted = localFileSourceToPath(trimmed);
  const unwrappedConverted = unwrapExtendedLocalWindowsDrivePath(converted);
  if (unwrappedConverted) {
    return unwrappedConverted;
  }

  if (WINDOWS_UNC_OR_DEVICE_PATH.test(converted)) {
    return null;
  }

  return converted;
}

export function resolveAssistantImageSource(input: {
  source: string;
  workspaceRoot?: string;
}): AssistantImageSourceResolution | null {
  const source = input.source.trim();
  if (!source) {
    return null;
  }

  if (/^(https?:|data:|blob:)/i.test(source)) {
    return { kind: "direct", uri: source };
  }

  const localPath = normalizeLocalImagePath(source);
  if (!localPath) {
    return null;
  }

  const readTarget = resolveFilePreviewReadTarget({
    path: localPath,
    workspaceRoot: input.workspaceRoot,
  });
  if (!readTarget) {
    return null;
  }

  return {
    kind: "file_rpc",
    cwd: readTarget.cwd,
    path: readTarget.path,
  };
}
