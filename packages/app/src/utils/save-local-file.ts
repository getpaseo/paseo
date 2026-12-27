import { File as FSFile, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { isWeb } from "@/constants/platform";
import { i18n } from "@/i18n/i18next";

export interface LocalFilePayload {
  /** Single buffer or ordered chunks (assembled into a zero-copy Blob on web and Electron). */
  parts: readonly Uint8Array[] | Uint8Array;
  fileName: string;
  mimeType: string | null;
}

export interface LocalTargetFile {
  readonly uri: string;
  readonly exists: boolean;
  write(content: Uint8Array): void;
}

export interface LocalFileSaveDeps {
  isWeb?: boolean;
  saveBrowserBlob?: (blob: Blob, fileName: string) => void;
  resolveTargetFile?: (fileName: string) => LocalTargetFile;
  isSharingAvailable?: () => Promise<boolean>;
  shareFile?: (uri: string, options: { mimeType?: string; dialogTitle: string }) => Promise<void>;
}

function normalizeParts(parts: readonly Uint8Array[] | Uint8Array): readonly Uint8Array[] {
  return parts instanceof Uint8Array ? [parts] : parts;
}

function toBlobPart(part: Uint8Array): BlobPart {
  if (part.buffer instanceof ArrayBuffer) {
    return new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
  }
  // Standard DOM BlobPart excludes SharedArrayBuffer-backed views.
  return new Uint8Array(part);
}

function concatParts(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 0) {
    return new Uint8Array(0);
  }
  if (parts.length === 1) {
    return parts[0];
  }
  let totalBytes = 0;
  for (const part of parts) {
    totalBytes += part.byteLength;
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  return combined;
}

/**
 * Triggers a browser download for a Blob on web and Electron.
 */
export function saveBrowserBlob(file: Blob, fileName: string): void {
  if (typeof document === "undefined") {
    return;
  }

  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  // The browser may still be reading the blob while its save prompt is open.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Picks a non-colliding file path in the cache (or document) directory on iOS, Android, and GPUI.
 */
export function resolveLocalTargetFile(
  fileName: string,
  createFile: (name: string) => LocalTargetFile = createDefaultTargetFile,
): LocalTargetFile {
  const safeName = sanitizeLocalFileName(fileName);
  const split = splitFileName(safeName);
  let targetFile = createFile(safeName);
  let suffix = 1;

  while (targetFile.exists) {
    targetFile = createFile(`${split.base} (${suffix})${split.ext}`);
    suffix += 1;
  }

  return targetFile;
}

function createDefaultTargetFile(safeName: string): LocalTargetFile {
  const directory = Paths.cache ?? Paths.document;
  if (!directory) {
    throw new Error("No download directory available.");
  }
  return new FSFile(directory, safeName);
}

/**
 * Writes local bytes to the platform destination. Web and Electron hand a zero-copy Blob to the
 * browser's download manager and return `null`; iOS, Android, and GPUI write to cache and return
 * the file URI for sharing/saving.
 */
export async function writeLocalFile(
  { parts, fileName, mimeType }: LocalFilePayload,
  deps: Pick<LocalFileSaveDeps, "isWeb" | "saveBrowserBlob" | "resolveTargetFile"> = {},
): Promise<string | null> {
  const normalized = normalizeParts(parts);
  const web = deps.isWeb ?? isWeb;
  if (web) {
    const blob = new Blob(normalized.map(toBlobPart), {
      type: mimeType ?? "application/octet-stream",
    });
    const saveBlob = deps.saveBrowserBlob ?? saveBrowserBlob;
    saveBlob(blob, fileName);
    return null;
  }
  // Resolve and write in one tick so two saves of the same name cannot pick the same path.
  const resolveTarget = deps.resolveTargetFile ?? resolveLocalTargetFile;
  const targetFile = resolveTarget(fileName);
  targetFile.write(concatParts(normalized));
  return targetFile.uri;
}

/**
 * Offers a saved cache file through the platform share sheet (iOS/Android) or native save dialog
 * (GPUI).
 */
export async function shareLocalFile(
  uri: string,
  mimeType: string | null,
  fileName: string,
  deps: Pick<LocalFileSaveDeps, "isSharingAvailable" | "shareFile"> = {},
): Promise<void> {
  const isAvailable = deps.isSharingAvailable ?? Sharing.isAvailableAsync;
  if (await isAvailable()) {
    const share = deps.shareFile ?? Sharing.shareAsync;
    await share(uri, {
      mimeType: mimeType ?? undefined,
      dialogTitle: fileName
        ? i18n.t("downloads.shareFileNamed", { fileName })
        : i18n.t("downloads.shareFile"),
    });
  }
}

/**
 * Saves bytes produced on this device across all 5 platforms:
 * - Web / Electron: zero-copy Blob download via the browser's download manager.
 * - iOS / Android: write to cache via `expo-file-system` and open the share sheet.
 * - GPUI desktop: write to cache and open the native Save dialog via `expo-sharing`.
 */
export async function saveLocalFile(
  file: LocalFilePayload,
  deps: LocalFileSaveDeps = {},
): Promise<void> {
  const savedUri = await writeLocalFile(file, deps);
  if (savedUri !== null) {
    await shareLocalFile(savedUri, file.mimeType, file.fileName, deps);
  }
}

function sanitizeLocalFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (!trimmed) {
    return "download";
  }
  return trimmed.replace(/[\\/:*?"<>|]+/g, "_");
}

function splitFileName(fileName: string): { base: string; ext: string } {
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot <= 0) {
    return { base: fileName, ext: "" };
  }
  return {
    base: fileName.slice(0, lastDot),
    ext: fileName.slice(lastDot),
  };
}
