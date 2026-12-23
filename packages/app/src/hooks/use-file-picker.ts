import { useCallback, useRef } from "react";
import * as DocumentPicker from "expo-document-picker";
import { File, FileMode } from "expo-file-system";
import { getDesktopHost, isElectronRuntime } from "@/desktop/host";
import { isWeb } from "@/constants/platform";
import { getMimeTypeFromPath } from "@/attachments/file-types";
import { assertWithinUploadLimit } from "@/attachments/upload-limit";
import { readInChunks } from "@/attachments/read-in-chunks";
import {
  readDesktopFileBytes,
  selectedFileFromWebFile,
  type SelectedFile,
} from "@/attachments/selected-file";

async function pickFilesWithDesktopDialog(): Promise<SelectedFile[] | null> {
  const dialog = getDesktopHost()?.dialog;
  const dialogOpen = dialog?.open;
  if (typeof dialogOpen !== "function") {
    throw new Error("Desktop dialog API is not available.");
  }

  const selection = await dialogOpen({
    directory: false,
    multiple: true,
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
    result.push({
      fileName,
      mimeType,
      readBytes: (limit) => readDesktopFileBytes(filePath, limit),
    });
  }

  return result;
}

function pickFilesWithWebInput(): Promise<SelectedFile[] | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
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

async function pickFilesWithDocumentPicker(): Promise<SelectedFile[] | null> {
  const result = await DocumentPicker.getDocumentAsync({
    multiple: true,
    copyToCacheDirectory: true,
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
  // Not File.bytes(): Android would hold the whole file in the Java heap and run out of memory.
  bytes: async (uri) => {
    const handle = new File(uri).open(FileMode.ReadOnly);
    try {
      return await readInChunks(handle);
    } finally {
      handle.close();
    }
  },
};

export function selectedFileFromPickerAsset(input: {
  asset: Pick<DocumentPicker.DocumentPickerAsset, "name" | "mimeType" | "size" | "uri">;
  files: PickedFileAccess;
}): SelectedFile {
  const { asset, files } = input;
  return {
    fileName: asset.name,
    mimeType: asset.mimeType ?? getMimeTypeFromPath(asset.name),
    readBytes: async (limit) => {
      // The picker reports no size on Android when the provider has none, and 0 on iOS when it
      // cannot stat the file, so fall back to the cached copy.
      assertWithinUploadLimit(asset.name, asset.size || files.size(asset.uri), limit);
      return files.bytes(asset.uri);
    },
  };
}

export function useFilePicker() {
  const isPickingRef = useRef(false);

  const pickFiles = useCallback(async (): Promise<SelectedFile[] | null> => {
    if (isPickingRef.current) {
      return null;
    }
    isPickingRef.current = true;

    try {
      if (isWeb && isElectronRuntime()) {
        return await pickFilesWithDesktopDialog();
      }

      if (isWeb) {
        return await pickFilesWithWebInput();
      }

      return await pickFilesWithDocumentPicker();
    } catch (error) {
      console.error("[FilePicker] Failed to pick files:", error);
      throw error;
    } finally {
      isPickingRef.current = false;
    }
  }, []);

  return { pickFiles };
}
