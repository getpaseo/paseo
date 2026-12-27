import { Directory, EncodingType, File, FileMode, Paths } from "expo-file-system";
import { Image } from "expo-image";
import * as Sharing from "expo-sharing";
import { Alert } from "react-native";
import { i18n } from "@/i18n/i18next";
import { getRasterImageMimeTypeFromPath } from "./file-types";
import { photoFormat, photoName } from "./photo-format";
import { parseImageDataUrl, pathToFileUri } from "./utils";

const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
let sharing = false;

async function downloadPhoto(uri: string, destination: File, signal?: AbortSignal): Promise<File> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeout = setTimeout(cancel, 60_000);
  signal?.addEventListener("abort", cancel);
  try {
    return await File.downloadFileAsync(uri, destination, {
      signal: controller.signal,
      onProgress: ({ totalBytes, bytesWritten }) => {
        if (totalBytes > MAX_DOWNLOAD_BYTES || bytesWritten > MAX_DOWNLOAD_BYTES) cancel();
      },
    });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
}

async function resolvePhoto(uri: string, staging: File, signal?: AbortSignal): Promise<File> {
  if (uri.startsWith("file:///")) return new File(uri);
  if (/^https?:\/\//i.test(uri)) {
    const path = await Image.getCachePathAsync(uri);
    if (path) {
      const cached = new File(pathToFileUri(path));
      if (cached.exists) return cached;
    }
    if (signal?.aborted) throw new Error("Share cancelled");
    return downloadPhoto(uri, staging, signal);
  }
  if (uri.startsWith("data:image/") && uri.length <= (MAX_DOWNLOAD_BYTES * 4) / 3 + 128) {
    const data = parseImageDataUrl(uri);
    if (data) {
      staging.create();
      staging.write(data.base64, { encoding: EncodingType.Base64 });
      return staging;
    }
  }
  throw new Error("Unsupported photo source");
}

function readFormat(file: File) {
  const handle = file.open(FileMode.ReadOnly);
  try {
    return photoFormat(handle.readBytes(12));
  } finally {
    handle.close();
  }
}

async function presentPhoto(uri: string, fileName?: string | null, signal?: AbortSignal) {
  if (!(await Sharing.isAvailableAsync())) throw new Error("Sharing is unavailable");
  if (signal?.aborted) return;
  const directory = new Directory(Paths.cache, `paseo-photo-${Date.now()}`);
  directory.create();
  try {
    const staging = new File(directory, "download");
    const source = await resolvePhoto(uri, staging, signal);
    if (signal?.aborted) return;
    if (source.uri === staging.uri && source.size > MAX_DOWNLOAD_BYTES) {
      throw new Error("Photo exceeds download limit");
    }
    const format = readFormat(source);
    if (!format) throw new Error("Unsupported photo format");
    const destination = new File(directory, photoName(fileName, format));
    // Never rename the original attachment or a file owned by the shared image cache.
    if (source.uri === staging.uri) await source.move(destination);
    else await source.copy(destination);
    if (signal?.aborted) return;
    await Sharing.shareAsync(destination.uri, {
      UTI: format.uti,
      mimeType: getRasterImageMimeTypeFromPath(destination.name) ?? undefined,
      dialogTitle: i18n.t("message.attachments.sharePhoto"),
    });
  } finally {
    // Expo resolves after the activity sheet closes, including when the user cancels.
    if (directory.exists) directory.delete();
  }
}

/** Present the same original photo from an inline long press or the full-screen toolbar. */
export async function sharePhoto(
  uri: string,
  fileName?: string | null,
  signal?: AbortSignal,
): Promise<void> {
  if (sharing || signal?.aborted) return;
  sharing = true;
  try {
    await presentPhoto(uri, fileName, signal);
  } catch {
    if (!signal?.aborted) Alert.alert(i18n.t("message.attachments.sharePhotoFailed"));
  } finally {
    sharing = false;
  }
}
