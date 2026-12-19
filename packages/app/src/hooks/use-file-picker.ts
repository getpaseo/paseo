import { useCallback, useRef } from "react";
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import { getDesktopHost, isElectronRuntime } from "@/desktop/host";
import { isWeb } from "@/constants/platform";
import { AUDIO_FILE_EXTENSIONS, getMimeTypeFromPath } from "@/attachments/file-types";
import { FILE_UPLOAD_MAX_BYTES } from "@/attachments/upload-limit";
import { i18n } from "@/i18n/i18next";
import {
  readDesktopFileBytes,
  selectedFileFromWebFile,
  type SelectedFile,
} from "@/attachments/selected-file";

/** `"audio"` narrows the picker to audio files; the default offers every file. */
export type FilePickerKind = "any" | "audio";

async function pickFilesWithDesktopDialog(kind: FilePickerKind): Promise<SelectedFile[] | null> {
  const dialog = getDesktopHost()?.dialog;
  const dialogOpen = dialog?.open;
  if (typeof dialogOpen !== "function") {
    throw new Error("Desktop dialog API is not available.");
  }

  const selection = await dialogOpen({
    directory: false,
    multiple: true,
    ...(kind === "audio"
      ? { filters: [{ name: "Audio", extensions: AUDIO_FILE_EXTENSIONS }] }
      : {}),
  });

  if (!selection) {
    return null;
  }

  const paths = Array.isArray(selection) ? selection : [selection];
  if (paths.length === 0) {
    return null;
  }

  const result: SelectedFile[] = [];

  for (const filePath of paths) {
    const fileName = filePath.split("/").pop() ?? filePath.split("\\").pop() ?? filePath;
    const mimeType = getMimeTypeFromPath(filePath);
    result.push({ fileName, mimeType, readBytes: () => readDesktopFileBytes(filePath) });
  }

  return result;
}

function pickFilesWithWebInput(kind: FilePickerKind): Promise<SelectedFile[] | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    if (kind === "audio") input.accept = "audio/*";
    input.style.display = "none";

    input.addEventListener("change", async () => {
      const files = Array.from(input.files ?? []);
      if (files.length === 0) {
        resolve(null);
        return;
      }

      resolve(files.map(selectedFileFromWebFile));
    });

    input.addEventListener("cancel", () => {
      resolve(null);
    });

    document.body.appendChild(input);
    input.click();

    // Clean up after a short delay to allow the change event to fire
    setTimeout(() => {
      input.remove();
    }, 60_000);
  });
}

async function pickFilesWithDocumentPicker(kind: FilePickerKind): Promise<SelectedFile[] | null> {
  const result = await DocumentPicker.getDocumentAsync({
    multiple: true,
    copyToCacheDirectory: true,
    ...(kind === "audio" ? { type: "audio/*" } : {}),
  });

  if (result.canceled || result.assets.length === 0) {
    return null;
  }

  return result.assets.map((asset) => selectedFileFromPickerAsset({ asset, files: nativeFiles }));
}

export interface PickedFileAccess {
  size(uri: string): number;
  bytes(uri: string): Promise<Uint8Array>;
}

const nativeFiles: PickedFileAccess = {
  size: (uri) => new File(uri).size,
  bytes: (uri) => new File(uri).bytes(),
};

export function selectedFileFromPickerAsset(input: {
  asset: Pick<DocumentPicker.DocumentPickerAsset, "name" | "mimeType" | "size" | "uri">;
  files: PickedFileAccess;
}): SelectedFile {
  const { asset, files } = input;
  return {
    fileName: asset.name,
    mimeType: asset.mimeType ?? getMimeTypeFromPath(asset.name),
    readBytes: async () => {
      // Android File.bytes() holds the whole file in the Java heap, so an oversized file must be
      // rejected before it is read. The picker reports no size on Android when the provider has
      // none, and 0 on iOS when it cannot stat the file, so fall back to the cached copy.
      if ((asset.size || files.size(asset.uri)) > FILE_UPLOAD_MAX_BYTES) {
        throw new Error(
          i18n.t("composer.errors.fileTooLarge", { size: "50MB", fileName: asset.name }),
        );
      }
      return files.bytes(asset.uri);
    },
  };
}

export function useFilePicker() {
  const isPickingRef = useRef(false);

  const pickFiles = useCallback(
    async (kind: FilePickerKind = "any"): Promise<SelectedFile[] | null> => {
      if (isPickingRef.current) {
        return null;
      }
      isPickingRef.current = true;

      try {
        if (isWeb && isElectronRuntime()) {
          return await pickFilesWithDesktopDialog(kind);
        }

        if (isWeb) {
          return await pickFilesWithWebInput(kind);
        }

        return await pickFilesWithDocumentPicker(kind);
      } catch (error) {
        console.error("[FilePicker] Failed to pick files:", error);
        throw error;
      } finally {
        isPickingRef.current = false;
      }
    },
    [],
  );

  return { pickFiles };
}
