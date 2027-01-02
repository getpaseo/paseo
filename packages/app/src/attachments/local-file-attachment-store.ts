import type { AttachmentFileSystem } from "@/attachments/attachment-file-system";
import {
  type AttachmentStore,
  type AttachmentStorageType,
  type AttachmentMetadata,
  type SaveAttachmentInput,
} from "@/attachments/types";
import {
  appendFileName,
  fileUriToPath,
  generateAttachmentId,
  getFileExtensionFromName,
  normalizeMimeType,
  parseDataUrl,
  pathToFileUri,
} from "@/attachments/utils";

const IMAGE_EXTENSION_BY_MIME_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/tiff": ".tiff",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
};

function extensionForAttachment(params: { fileName?: string | null; mimeType: string }): string {
  const fromName = getFileExtensionFromName(params.fileName);
  if (fromName) {
    return fromName;
  }
  return IMAGE_EXTENSION_BY_MIME_TYPE[params.mimeType] ?? ".img";
}

async function ensureDirectory(fileSystem: AttachmentFileSystem, uri: string): Promise<void> {
  const info = await fileSystem.getInfo(uri);
  if (info.exists && info.isDirectory) {
    return;
  }
  await fileSystem.makeDirectory(uri, { intermediates: true });
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  // React Native's fetch cannot read data URLs. Decode the embedded bytes locally.
  const { base64 } = parseDataUrl(dataUrl);
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

async function blobToBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

async function writeFromSource(input: {
  fileSystem: AttachmentFileSystem;
  source: SaveAttachmentInput["source"];
  targetUri: string;
  mimeType: string;
}): Promise<void> {
  if (input.source.kind === "file_uri") {
    const from = pathToFileUri(input.source.uri);
    if (from === input.targetUri) {
      return;
    }
    await input.fileSystem.copy({ from, to: input.targetUri });
    return;
  }

  let bytes: Uint8Array;
  if (input.source.kind === "data_url") {
    bytes = dataUrlToBytes(input.source.dataUrl);
  } else if (input.source.kind === "blob") {
    bytes = await blobToBytes(input.source.blob);
  } else {
    bytes = input.source.bytes;
  }

  await input.fileSystem.writeBytes(input.targetUri, bytes);
}

function attachmentUri(metadata: AttachmentMetadata): string {
  return pathToFileUri(metadata.storageKey);
}

export type LocalFileAttachmentBaseDirectory = "cache" | "document";

function joinBaseDirectory(root: string | null, name: string): string | null {
  if (!root) {
    return null;
  }
  const normalizedRoot = root.endsWith("/") ? root : `${root}/`;
  return `${normalizedRoot}${name}/`;
}

function resolveRootDirectory(
  fileSystem: AttachmentFileSystem,
  directory: LocalFileAttachmentBaseDirectory,
): string | null {
  return directory === "document" ? fileSystem.documentDirectory : fileSystem.cacheDirectory;
}

function resolveActiveBaseDirectory(
  fileSystem: AttachmentFileSystem,
  requested: LocalFileAttachmentBaseDirectory,
  baseDirectoryName: string,
): string | null {
  const preferred = joinBaseDirectory(
    resolveRootDirectory(fileSystem, requested),
    baseDirectoryName,
  );
  if (preferred) {
    return preferred;
  }
  if (requested === "document") {
    return joinBaseDirectory(fileSystem.cacheDirectory, baseDirectoryName);
  }
  return null;
}

function collectCandidateUris(input: {
  id: string;
  extension: string;
  storageKey?: string;
  baseDirectory: string | null;
  legacyDirectories: readonly string[];
}): string[] {
  if (input.storageKey) {
    return [pathToFileUri(input.storageKey)];
  }
  const directories: string[] = [];
  if (input.baseDirectory) {
    directories.push(input.baseDirectory);
  }
  for (const legacyDirectory of input.legacyDirectories) {
    directories.push(legacyDirectory);
  }
  return directories.map((directory) => appendFileName(directory, `${input.id}${input.extension}`));
}

export function createLocalFileAttachmentStore(params: {
  storageType: Extract<AttachmentStorageType, "desktop-file" | "native-file">;
  baseDirectoryName: string;
  fileSystem: AttachmentFileSystem;
  /** Defaults to "cache". Falls back to "cache" when "document" is requested and unavailable. */
  baseDirectory?: LocalFileAttachmentBaseDirectory;
  /** Additional directories searched when `storageKey` is omitted and swept by `garbageCollect`. */
  legacyBaseDirectories?: readonly LocalFileAttachmentBaseDirectory[];
  resolvePreviewUrl: (attachment: AttachmentMetadata) => Promise<string>;
  releasePreviewUrl?: (input: { attachment: AttachmentMetadata; url: string }) => Promise<void>;
}): AttachmentStore {
  const { fileSystem } = params;
  const requestedBaseDirectory = params.baseDirectory ?? "cache";
  const baseDirectory = resolveActiveBaseDirectory(
    fileSystem,
    requestedBaseDirectory,
    params.baseDirectoryName,
  );
  const legacyDirectories: string[] = [];
  for (const legacyBase of params.legacyBaseDirectories ?? []) {
    const dir = joinBaseDirectory(
      resolveRootDirectory(fileSystem, legacyBase),
      params.baseDirectoryName,
    );
    if (dir && dir !== baseDirectory && !legacyDirectories.includes(dir)) {
      legacyDirectories.push(dir);
    }
  }

  async function resolveTarget(input: SaveAttachmentInput): Promise<{
    id: string;
    mimeType: string;
    fileName: string | null;
    createdAt: number;
    targetUri: string;
    storageKey: string;
  }> {
    if (!baseDirectory) {
      throw new Error(
        requestedBaseDirectory === "document"
          ? "Attachment file-system documentDirectory and cacheDirectory are unavailable."
          : "Attachment file-system cacheDirectory is unavailable.",
      );
    }

    await ensureDirectory(fileSystem, baseDirectory);

    const id = input.id ?? generateAttachmentId();
    let mimeTypeFromSource: string | undefined;
    if (input.source.kind === "data_url") {
      mimeTypeFromSource = parseDataUrl(input.source.dataUrl).mimeType;
    } else if (input.source.kind === "blob") {
      mimeTypeFromSource = input.source.blob.type;
    } else {
      mimeTypeFromSource = undefined;
    }
    const mimeType = normalizeMimeType(input.mimeType ?? mimeTypeFromSource);
    const fileName = input.fileName ?? null;
    const extension = extensionForAttachment({ fileName, mimeType });
    const createdAt = Date.now();
    const targetUri = appendFileName(baseDirectory, `${id}${extension}`);
    const storageKey = fileUriToPath(targetUri);

    return {
      id,
      mimeType,
      fileName,
      createdAt,
      targetUri,
      storageKey,
    };
  }

  return {
    storageType: params.storageType,

    async save(input): Promise<AttachmentMetadata> {
      const target = await resolveTarget(input);
      let byteSize: number | null = null;
      if (
        input.id !== undefined &&
        input.source.kind === "bytes" &&
        input.source.bytes.byteLength > 0
      ) {
        const existing = await fileSystem.getInfo(target.targetUri);
        if (
          existing.exists &&
          !existing.isDirectory &&
          existing.size === input.source.bytes.byteLength
        ) {
          byteSize = existing.size;
        }
      }
      if (byteSize === null) {
        await writeFromSource({
          fileSystem,
          source: input.source,
          targetUri: target.targetUri,
          mimeType: target.mimeType,
        });
        const info = await fileSystem.getInfo(target.targetUri);
        byteSize = info.exists ? info.size : null;
      }
      return {
        id: target.id,
        mimeType: target.mimeType,
        storageType: params.storageType,
        storageKey: target.storageKey,
        fileName: target.fileName,
        byteSize,
        createdAt: target.createdAt,
      };
    },

    async find(input): Promise<AttachmentMetadata | null> {
      const mimeType = normalizeMimeType(input.mimeType);
      const fileName = input.fileName ?? null;
      const extension = extensionForAttachment({ fileName, mimeType });
      const candidateUris = collectCandidateUris({
        id: input.id,
        extension,
        storageKey: input.storageKey,
        baseDirectory,
        legacyDirectories,
      });

      for (const targetUri of candidateUris) {
        const info = await fileSystem.getInfo(targetUri);
        if (info.exists && !info.isDirectory) {
          return {
            id: input.id,
            mimeType,
            storageType: params.storageType,
            storageKey: fileUriToPath(targetUri),
            fileName,
            byteSize: info.size,
            createdAt: Date.now(),
          };
        }
      }
      return null;
    },

    async encodeBase64({ attachment }): Promise<string> {
      return await fileSystem.readAsBase64(attachmentUri(attachment));
    },

    async readBytes({ attachment }): Promise<Uint8Array> {
      return await fileSystem.readBytes(attachmentUri(attachment));
    },

    async resolvePreviewUrl({ attachment }): Promise<string> {
      return await params.resolvePreviewUrl(attachment);
    },

    ...(params.releasePreviewUrl
      ? {
          async releasePreviewUrl(input: {
            attachment: AttachmentMetadata;
            url: string;
          }): Promise<void> {
            await params.releasePreviewUrl?.(input);
          },
        }
      : {}),

    async delete({ attachment }): Promise<void> {
      await fileSystem.delete(attachmentUri(attachment), { idempotent: true });
    },

    async garbageCollect({ referencedIds }): Promise<void> {
      const deleteUnreferencedEntries = async (directory: string): Promise<void> => {
        const entries = await fileSystem.listDirectory(directory);
        await Promise.all(
          entries.map(async (entryName) => {
            const id = entryName.split(".", 1)[0] ?? "";
            if (!id || referencedIds.has(id)) {
              return;
            }
            await fileSystem.delete(appendFileName(directory, entryName), {
              idempotent: true,
            });
          }),
        );
      };

      if (baseDirectory) {
        await ensureDirectory(fileSystem, baseDirectory);
        await deleteUnreferencedEntries(baseDirectory);
      }
      for (const legacyDirectory of legacyDirectories) {
        const info = await fileSystem.getInfo(legacyDirectory);
        if (!info.exists || !info.isDirectory) {
          continue;
        }
        await deleteUnreferencedEntries(legacyDirectory);
      }
    },
  };
}
