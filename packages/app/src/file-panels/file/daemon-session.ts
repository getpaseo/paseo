import type { DaemonClient, FileReadResult } from "@getpaseo/client/internal/daemon-client";
import type { FileVersion } from "@getpaseo/protocol/messages";
import { createAssistantImageFilePreviewAttachmentId } from "@/assistant-image/acquisition-cache";
import { computeSampledByteFingerprint } from "@/assistant-image/raster-dimensions";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import {
  findExistingAttachment,
  persistAttachmentFromBytes,
  readAttachmentBytes,
  releaseAttachmentPreviewUrl,
  resolveAttachmentPreviewUrl,
} from "@/attachments/service";
import type { AttachmentMetadata, FindAttachmentInput } from "@/attachments/types";
import { createPreviewAttachmentId, getFileNameFromPath } from "@/attachments/utils";
import {
  defaultWorkspaceFileCache,
  type WorkspaceFileCache,
} from "@/attachments/workspace-file-cache";
import type { FileKind, FileObservation, FileSession } from "./handle";

export interface DaemonFileFeatures {
  // COMPAT(workspaceFileEditing): added in v0.2.0, remove after 2027-01-18 once daemon floor >= v0.2.0.
  workspaceFileEditing: boolean;
  // COMPAT(fileByteWrites): added in v0.13.0, remove gate after 2027-04-20.
  fileByteWrites: boolean;
}

export interface DaemonFileSessionOptions {
  serverId?: string;
  fileCache?: WorkspaceFileCache;
  findAttachment?: (input: FindAttachmentInput) => Promise<AttachmentMetadata | null>;
  readAttachmentBytes?: (attachment: AttachmentMetadata) => Promise<Uint8Array>;
  persistAttachment?: (input: {
    id?: string;
    bytes: Uint8Array;
    mimeType?: string;
    fileName?: string | null;
  }) => Promise<AttachmentMetadata>;
  resolvePreviewUrl?: (attachment: AttachmentMetadata) => Promise<string>;
  releasePreviewUrl?: (input: { attachment: AttachmentMetadata; url: string }) => Promise<void>;
  retainAttachment?: (attachmentId: string) => () => void;
}

async function loadVerifiedCachedFile(options: {
  cacheTarget: { serverId: string; cwd: string; path: string };
  fileCache: WorkspaceFileCache;
  findAttachment: (input: FindAttachmentInput) => Promise<AttachmentMetadata | null>;
}) {
  const { cacheTarget, fileCache, findAttachment } = options;
  const cached = await fileCache.get(cacheTarget);
  if (!cached) {
    return null;
  }
  const found = await findAttachment({
    id: cached.attachment.id,
    mimeType: cached.attachment.mimeType,
    fileName: cached.attachment.fileName,
    storageKey: cached.attachment.storageKey,
  });
  const localValid =
    found !== null &&
    (cached.size <= 0 || found.byteSize == null || found.byteSize === cached.size);
  if (localValid) {
    return { cached, verifiedAttachment: found };
  }
  await fileCache.delete(cacheTarget);
  return null;
}

async function persistReadImageFileCache(options: {
  cacheTarget: { serverId: string; cwd: string; path: string };
  targetPath: string;
  file: FileReadResult;
  fileCache: WorkspaceFileCache;
  persistAttachment: NonNullable<DaemonFileSessionOptions["persistAttachment"]>;
  persistedByBytes: WeakMap<Uint8Array, AttachmentMetadata>;
}): Promise<void> {
  const { cacheTarget, targetPath, file, fileCache, persistAttachment, persistedByBytes } = options;
  if (file.kind !== "image" || !file.revision) {
    return;
  }
  const resolvedPath = file.path || targetPath;
  const attachment = await persistAttachment({
    id: createAssistantImageFilePreviewAttachmentId({
      serverId: cacheTarget.serverId,
      mimeType: file.mime,
      path: resolvedPath,
      size: file.size,
      modifiedAt: file.modifiedAt,
      revision: file.revision,
      byteFingerprint: computeSampledByteFingerprint(file.bytes),
      contentLength: file.bytes.byteLength,
    }),
    bytes: file.bytes,
    mimeType: file.mime,
    fileName: getFileNameFromPath(resolvedPath),
  });
  persistedByBytes.set(file.bytes, attachment);
  await fileCache.set({
    ...cacheTarget,
    revision: file.revision,
    attachment,
    size: file.size,
    mimeType: file.mime,
    modifiedAt: file.modifiedAt,
  });
}

async function readCachedOrRemoteFile(options: {
  client: DaemonClient;
  target: { cwd: string; path: string };
  cacheTarget: { serverId: string; cwd: string; path: string } | null;
  fileCache: WorkspaceFileCache;
  findAttachment: (input: FindAttachmentInput) => Promise<AttachmentMetadata | null>;
  readCachedBytes: (attachment: AttachmentMetadata) => Promise<Uint8Array>;
  persistedByBytes: WeakMap<Uint8Array, AttachmentMetadata>;
}): Promise<{ file: FileReadResult; fromCache: boolean }> {
  const {
    client,
    target,
    cacheTarget,
    fileCache,
    findAttachment,
    readCachedBytes,
    persistedByBytes,
  } = options;
  const readConditional =
    typeof client.readFileConditional === "function"
      ? client.readFileConditional.bind(client)
      : null;
  const verified = cacheTarget
    ? await loadVerifiedCachedFile({ cacheTarget, fileCache, findAttachment })
    : null;

  if (verified && cacheTarget && readConditional) {
    const conditional = await readConditional(target.cwd, target.path, {
      ifRevision: verified.cached.revision,
    });
    if (conditional.status === "modified") {
      const { status: _status, ...modifiedFile } = conditional;
      return { file: modifiedFile, fromCache: false };
    }
    try {
      const localBytes = await readCachedBytes(verified.verifiedAttachment);
      if (verified.cached.size <= 0 || localBytes.byteLength === verified.cached.size) {
        persistedByBytes.set(localBytes, verified.verifiedAttachment);
        return {
          file: {
            bytes: localBytes,
            size: conditional.size || verified.cached.size,
            modifiedAt: conditional.modifiedAt || verified.cached.modifiedAt || "",
            revision: conditional.revision || verified.cached.revision,
            path: conditional.path,
            mime: conditional.mime,
            kind: conditional.kind,
          },
          fromCache: true,
        };
      }
    } catch {
      // Fall back to a full read if local cached bytes vanished or failed to read.
    }
    await fileCache.delete(cacheTarget);
    return { file: await client.readFile(target.cwd, target.path), fromCache: false };
  }

  if (readConditional) {
    const conditional = await readConditional(target.cwd, target.path);
    if (conditional.status !== "modified") {
      throw new Error("File unavailable.");
    }
    const { status: _status, ...modifiedFile } = conditional;
    return { file: modifiedFile, fromCache: false };
  }

  return { file: await client.readFile(target.cwd, target.path), fromCache: false };
}

/** A file session over a daemon connection. */
export function createDaemonFileSession(
  client: DaemonClient,
  features: DaemonFileFeatures,
  options?: DaemonFileSessionOptions,
): FileSession {
  const serverId = options?.serverId;
  const fileCache = options?.fileCache ?? defaultWorkspaceFileCache;
  const findAttachment = options?.findAttachment ?? findExistingAttachment;
  const readCachedBytes = options?.readAttachmentBytes ?? readAttachmentBytes;
  const persistAttachment = options?.persistAttachment ?? persistAttachmentFromBytes;
  const resolveUrl = options?.resolvePreviewUrl ?? resolveAttachmentPreviewUrl;
  const releaseUrl = options?.releasePreviewUrl ?? releaseAttachmentPreviewUrl;
  const retainAttachment = options?.retainAttachment ?? retainAttachmentForGarbageCollection;
  const persistedByBytes = new WeakMap<Uint8Array, AttachmentMetadata>();

  return {
    async observe(target, onObservation) {
      if (!features.workspaceFileEditing) {
        // COMPAT(workspaceFileEditing): the host cannot observe files; its read is the stat.
        return {
          initial: statFromRead(await client.readFile(target.cwd, target.path)),
          unsubscribe() {},
        };
      }
      let kind: { kind: FileKind; mimeType: string } | null = null;
      const classify = (version: FileVersion): FileObservation => {
        if (version.status !== "ready") return version;
        if (version.kind && version.mimeType) {
          kind = { kind: version.kind, mimeType: version.mimeType };
        }
        // COMPAT(fileVersionKind): added in v0.13.0, remove after 2027-04-20. Older daemons
        // classify a file only when reading it; the first read's kind stands for later versions.
        if (!kind) return { ...version, status: "error", error: "The file has no kind." };
        return { ...version, ...kind };
      };
      const subscription = await client.subscribeFile(target, (version) =>
        onObservation(classify(version)),
      );
      const initial = subscription.initial;
      if (initial.status === "ready" && !initial.kind) {
        // COMPAT(fileVersionKind): see above.
        const read = statFromRead(await client.readFile(target.cwd, target.path));
        kind = { kind: read.kind, mimeType: read.mimeType };
      }
      return {
        initial: classify(initial),
        unsubscribe() {
          void subscription.unsubscribe();
        },
      };
    },
    async read(target) {
      const cacheTarget = serverId ? { serverId, cwd: target.cwd, path: target.path } : null;
      const { file, fromCache } = await readCachedOrRemoteFile({
        client,
        target,
        cacheTarget,
        fileCache,
        findAttachment,
        readCachedBytes,
        persistedByBytes,
      });
      if (cacheTarget && !fromCache) {
        await persistReadImageFileCache({
          cacheTarget,
          targetPath: target.path,
          file,
          fileCache,
          persistAttachment,
          persistedByBytes,
        });
      }
      return file;
    },
    async write({ target, content, ...expected }) {
      if (!features.workspaceFileEditing) throw new Error("Update the host to edit files.");
      if (typeof content === "string") {
        return client.writeFile({ ...target, content, ...expected });
      }
      if (!features.fileByteWrites) throw new Error("Update the host to write binary files.");
      return client.writeFile({
        ...target,
        content: bytesToBase64(content),
        contentEncoding: "base64",
        ...expected,
      });
    },
    async createUrl({ target, bytes, mimeType }) {
      const attachment =
        persistedByBytes.get(bytes) ??
        (await persistAttachment({
          id: createPreviewAttachmentId({
            mimeType,
            path: `${target.cwd}/${target.path}`,
            contentLength: bytes.byteLength,
            contentKey: String(Date.now()),
          }),
          bytes,
          mimeType,
          fileName: getFileNameFromPath(target.path),
        }));
      const releaseRetention = retainAttachment(attachment.id);
      let url: string;
      try {
        url = await resolveUrl(attachment);
      } catch (error) {
        releaseRetention();
        throw error;
      }
      return {
        url,
        release() {
          releaseRetention();
          void releaseUrl({ attachment, url });
        },
      };
    },
  };
}

function statFromRead(file: FileReadResult): Extract<FileObservation, { status: "ready" }> {
  return {
    status: "ready",
    size: file.size,
    modifiedAt: file.modifiedAt,
    revision: file.revision,
    kind: file.kind,
    mimeType: file.mime,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}
