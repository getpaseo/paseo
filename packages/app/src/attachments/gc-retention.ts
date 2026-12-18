import AsyncStorage from "@react-native-async-storage/async-storage";

const PINNED_UPLOAD_STORAGE_KEY = "@paseo:pinned-upload-attachments:v1";
const PINNED_UPLOAD_CACHE_VERSION = 1;
const MAX_PINNED_UPLOAD_IDS = 128;

const retentionCounts = new Map<string, number>();
const pinnedUploadIds = new Set<string>();
let pinnedHydratePromise: Promise<void> | null = null;
let pinnedPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pinnedWriteQueue: Promise<void> = Promise.resolve();

async function hydratePinnedUploads(): Promise<void> {
  if (!pinnedHydratePromise) {
    pinnedHydratePromise = (async () => {
      try {
        const raw = await AsyncStorage.getItem(PINNED_UPLOAD_STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw) as { version?: unknown; uploadIds?: unknown };
        if (parsed.version !== PINNED_UPLOAD_CACHE_VERSION || !Array.isArray(parsed.uploadIds)) {
          return;
        }
        for (const id of parsed.uploadIds) {
          if (typeof id === "string" && id && !pinnedUploadIds.has(id)) {
            pinnedUploadIds.add(id);
          }
        }
        while (pinnedUploadIds.size > MAX_PINNED_UPLOAD_IDS) {
          const oldest = pinnedUploadIds.values().next().value;
          if (oldest === undefined) break;
          pinnedUploadIds.delete(oldest);
        }
      } catch {
        // Corrupt pinned upload list is disposable.
      }
    })();
  }
  await pinnedHydratePromise;
}

function schedulePersistPinnedUploads(): void {
  if (pinnedPersistTimer) return;
  pinnedPersistTimer = setTimeout(() => {
    pinnedPersistTimer = null;
    const payload = JSON.stringify({
      version: PINNED_UPLOAD_CACHE_VERSION,
      uploadIds: Array.from(pinnedUploadIds),
    });
    pinnedWriteQueue = pinnedWriteQueue
      .catch(() => undefined)
      .then(() => AsyncStorage.setItem(PINNED_UPLOAD_STORAGE_KEY, payload))
      .catch(() => undefined);
  }, 250);
}

export function retainAttachmentForGarbageCollection(attachmentId: string): () => void {
  retentionCounts.set(attachmentId, (retentionCounts.get(attachmentId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const nextCount = (retentionCounts.get(attachmentId) ?? 1) - 1;
    if (nextCount <= 0) {
      retentionCounts.delete(attachmentId);
      return;
    }
    retentionCounts.set(attachmentId, nextCount);
  };
}

export function collectRetainedAttachmentIds(): ReadonlySet<string> {
  return new Set(retentionCounts.keys());
}

export async function retainPinnedUploadAttachmentId(attachmentId: string): Promise<void> {
  if (!attachmentId) return;
  await hydratePinnedUploads();
  pinnedUploadIds.delete(attachmentId);
  pinnedUploadIds.add(attachmentId);
  while (pinnedUploadIds.size > MAX_PINNED_UPLOAD_IDS) {
    const oldest = pinnedUploadIds.values().next().value;
    if (oldest === undefined) break;
    pinnedUploadIds.delete(oldest);
  }
  schedulePersistPinnedUploads();
}

export async function collectPinnedUploadAttachmentIds(): Promise<ReadonlySet<string>> {
  await hydratePinnedUploads();
  return new Set(pinnedUploadIds);
}
