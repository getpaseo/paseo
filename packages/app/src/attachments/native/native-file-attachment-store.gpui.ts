import { createExpoAttachmentFileSystem } from "@/attachments/attachment-file-system";
import { createLocalFileAttachmentStore } from "@/attachments/local-file-attachment-store";
import { pathToFileUri } from "@/attachments/utils";

/**
 * GPUI desktop keeps staged attachments under `cacheDirectory` (`appCache`) so desktop cache
 * cleanup continues to cover them, unlike mobile where `cacheDirectory` is OS-purgeable.
 */
export function createNativeFileAttachmentStore() {
  return createLocalFileAttachmentStore({
    storageType: "native-file",
    baseDirectoryName: "paseo-native-attachments",
    baseDirectory: "cache",
    fileSystem: createExpoAttachmentFileSystem(),
    resolvePreviewUrl: async (attachment) => pathToFileUri(attachment.storageKey),
  });
}
