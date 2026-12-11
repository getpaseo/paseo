import AsyncStorage from "@react-native-async-storage/async-storage";
import type { AttachmentMetadata, AttachmentStorageType } from "@/attachments/types";

const STORAGE_KEY = "@paseo:workspace-file-cache:v1";
const CACHE_VERSION = 1;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_UPLOAD_IDS = 128;
const PERSIST_DELAY_MS = 250;

export interface WorkspaceFileCacheStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export interface WorkspaceFileCacheTarget {
  serverId: string;
  cwd: string;
  path: string;
}

export interface CachedWorkspaceFileEntry extends WorkspaceFileCacheTarget {
  revision: string;
  attachment: AttachmentMetadata;
  size: number;
  mimeType: string;
  modifiedAt?: string;
  width?: number;
  height?: number;
}

export interface WorkspaceFileCache {
  get(target: WorkspaceFileCacheTarget): Promise<CachedWorkspaceFileEntry | null>;
  set(entry: CachedWorkspaceFileEntry): Promise<void>;
  delete(target: WorkspaceFileCacheTarget): Promise<void>;
  rememberProtectedAttachmentId(attachmentId: string): Promise<void>;
  collectProtectedAttachmentIds(): Promise<Set<string>>;
  flush(): Promise<void>;
  clear(): void;
}

function keyOf(target: WorkspaceFileCacheTarget): string {
  return JSON.stringify([target.serverId, target.cwd, target.path]);
}

function isStorageType(value: unknown): value is AttachmentStorageType {
  return value === "web-indexeddb" || value === "desktop-file" || value === "native-file";
}

function parseAttachmentMetadata(value: unknown): AttachmentMetadata | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.id !== "string" ||
    !candidate.id ||
    typeof candidate.mimeType !== "string" ||
    !isStorageType(candidate.storageType) ||
    typeof candidate.storageKey !== "string" ||
    !candidate.storageKey ||
    typeof candidate.createdAt !== "number"
  ) {
    return null;
  }
  return {
    id: candidate.id,
    mimeType: candidate.mimeType,
    storageType: candidate.storageType,
    storageKey: candidate.storageKey,
    ...(typeof candidate.fileName === "string" || candidate.fileName === null
      ? { fileName: candidate.fileName }
      : {}),
    ...(typeof candidate.byteSize === "number" || candidate.byteSize === null
      ? { byteSize: candidate.byteSize }
      : {}),
    createdAt: candidate.createdAt,
  };
}

function parseEntry(value: unknown): CachedWorkspaceFileEntry | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.serverId !== "string" ||
    !candidate.serverId ||
    typeof candidate.cwd !== "string" ||
    !candidate.cwd ||
    typeof candidate.path !== "string" ||
    !candidate.path ||
    typeof candidate.revision !== "string" ||
    !candidate.revision ||
    typeof candidate.size !== "number" ||
    typeof candidate.mimeType !== "string"
  ) {
    return null;
  }
  const attachment = parseAttachmentMetadata(candidate.attachment);
  if (!attachment) return null;
  return {
    serverId: candidate.serverId,
    cwd: candidate.cwd,
    path: candidate.path,
    revision: candidate.revision,
    attachment,
    size: candidate.size,
    mimeType: candidate.mimeType,
    ...(typeof candidate.modifiedAt === "string" ? { modifiedAt: candidate.modifiedAt } : {}),
    ...(typeof candidate.width === "number" ? { width: candidate.width } : {}),
    ...(typeof candidate.height === "number" ? { height: candidate.height } : {}),
  };
}

export function createWorkspaceFileCache(options?: {
  storage?: WorkspaceFileCacheStorage;
  maxEntries?: number;
  maxUploadIds?: number;
  persistDelayMs?: number;
}): WorkspaceFileCache {
  const storage = options?.storage ?? AsyncStorage;
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const maxUploadIds = Math.max(1, options?.maxUploadIds ?? DEFAULT_MAX_UPLOAD_IDS);
  const persistDelayMs = Math.max(0, options?.persistDelayMs ?? PERSIST_DELAY_MS);

  const entries = new Map<string, CachedWorkspaceFileEntry>();
  const uploadIds = new Set<string>();
  let hydratePromise: Promise<void> | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let writeQueue: Promise<void> = Promise.resolve();
  let dirtyBeforeHydrate = false;

  async function hydrate(): Promise<void> {
    if (!hydratePromise) {
      hydratePromise = (async () => {
        let raw: string | null;
        try {
          raw = await storage.getItem(STORAGE_KEY);
        } catch {
          return;
        }
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw) as {
            version?: unknown;
            entries?: unknown;
            uploadIds?: unknown;
          };
          if (parsed.version !== CACHE_VERSION) return;
          if (Array.isArray(parsed.entries)) {
            for (const candidate of parsed.entries) {
              const entry = parseEntry(candidate);
              if (!entry) continue;
              const key = keyOf(entry);
              if (!entries.has(key)) {
                entries.set(key, entry);
              }
            }
            enforceCapacity();
          }
          if (Array.isArray(parsed.uploadIds)) {
            for (const id of parsed.uploadIds) {
              if (typeof id === "string" && id && !uploadIds.has(id)) {
                uploadIds.add(id);
              }
            }
            enforceUploadCapacity();
          }
          if (dirtyBeforeHydrate) {
            dirtyBeforeHydrate = false;
            schedulePersist();
          }
        } catch {
          // Corrupt cache is disposable.
        }
      })();
    }
    await hydratePromise;
  }

  function enforceCapacity(): void {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  function enforceUploadCapacity(): void {
    while (uploadIds.size > maxUploadIds) {
      const oldest = uploadIds.values().next().value;
      if (oldest === undefined) break;
      uploadIds.delete(oldest);
    }
  }

  async function flush(): Promise<void> {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const payload = JSON.stringify({
      version: CACHE_VERSION,
      entries: Array.from(entries.values()),
      uploadIds: Array.from(uploadIds),
    });
    const write = writeQueue
      .catch(() => undefined)
      .then(() => storage.setItem(STORAGE_KEY, payload));
    writeQueue = write;
    await write.catch(() => undefined);
  }

  function schedulePersist(): void {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void flush();
    }, persistDelayMs);
  }

  return {
    async get(target) {
      await hydrate();
      const key = keyOf(target);
      const entry = entries.get(key);
      if (!entry) return null;
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    },

    async set(entry) {
      await hydrate();
      const key = keyOf(entry);
      entries.delete(key);
      entries.set(key, entry);
      enforceCapacity();
      dirtyBeforeHydrate = true;
      schedulePersist();
    },

    async delete(target) {
      await hydrate();
      if (entries.delete(keyOf(target))) {
        schedulePersist();
      }
    },

    async rememberProtectedAttachmentId(attachmentId) {
      if (!attachmentId) return;
      await hydrate();
      uploadIds.delete(attachmentId);
      uploadIds.add(attachmentId);
      enforceUploadCapacity();
      schedulePersist();
    },

    async collectProtectedAttachmentIds() {
      await hydrate();
      const ids = new Set<string>(uploadIds);
      for (const entry of entries.values()) {
        ids.add(entry.attachment.id);
      }
      return ids;
    },

    flush,

    clear() {
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      entries.clear();
      uploadIds.clear();
      dirtyBeforeHydrate = false;
      hydratePromise = Promise.resolve();
    },
  };
}

export const defaultWorkspaceFileCache = createWorkspaceFileCache();
