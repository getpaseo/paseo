import { createPreviewAttachmentId } from "@/attachments/utils";

export interface AssistantImageAcquisitionCache<T> {
  acquire(key: string, locate: () => Promise<T>, scopeKey?: string): Promise<T>;
  acquireRetained(
    key: string,
    locate: () => Promise<T>,
    scopeKey?: string,
  ): { promise: Promise<T>; value?: T; release: () => void };
  retainScope(scopeKey: string): () => void;
  peek(key: string): T | undefined;
  size(): number;
}

export function createAssistantImageOccurrenceKey(input: {
  agentId: string;
  itemId: string;
}): string {
  return `${input.agentId}:${input.itemId}`;
}

export function createAssistantImageFilePreviewAttachmentId(input: {
  serverId?: string;
  mimeType: string;
  path: string;
  size: number;
  modifiedAt?: string | null;
  revision?: string | null;
  byteFingerprint?: string | null;
  contentLength: number;
}): string {
  const versionParts = [
    input.serverId ?? "unknown-server",
    input.revision ?? "",
    input.byteFingerprint ?? "",
  ];
  return createPreviewAttachmentId({
    mimeType: input.mimeType,
    path: input.path,
    size: input.size,
    modifiedAt: input.modifiedAt,
    contentLength: input.contentLength,
    contentKey: versionParts.join(":"),
  });
}

export function createAssistantImageFileReadKey(input: {
  serverId?: string;
  cwd: string;
  path: string;
}): string {
  return `file-read:${input.serverId ?? "unknown-server"}:${input.cwd}:${input.path}`;
}

export function createAssistantImageFileAcquisitionKey(input: {
  serverId?: string;
  occurrenceKey: string;
  cwd: string;
  path: string;
}): string {
  return `file:${input.serverId ?? "unknown-server"}:${input.occurrenceKey}:${input.cwd}:${input.path}`;
}

export function createAssistantImageAcquisitionCache<T>(input: {
  capacity: number;
  onRetain?: (value: T) => () => void;
  evictOnRelease?: boolean;
}): AssistantImageAcquisitionCache<T> {
  if (!Number.isInteger(input.capacity) || input.capacity < 1) {
    throw new Error("Assistant image acquisition cache capacity must be a positive integer.");
  }
  interface CacheEntry {
    pending: Promise<T>;
    resolved: boolean;
    value?: T;
    release: (() => void) | null;
    activeConsumers: number;
    scopeKey?: string;
  }
  const entries = new Map<string, CacheEntry>();
  const scopeCounts = new Map<string, number>();

  const evict = (key: string, entry: CacheEntry) => {
    if (entries.get(key) === entry) {
      entries.delete(key);
    }
    entry.release?.();
    entry.release = null;
  };

  const isScopeRetained = (scopeKey: string | undefined): boolean =>
    scopeKey !== undefined && (scopeCounts.get(scopeKey) ?? 0) > 0;

  const maybeEvictReleased = (key: string, entry: CacheEntry) => {
    if (input.evictOnRelease && entry.activeConsumers === 0 && !isScopeRetained(entry.scopeKey)) {
      evict(key, entry);
    }
  };

  const enforceCapacity = () => {
    while (entries.size > input.capacity) {
      let evicted = false;
      for (const [key, entry] of entries) {
        if (!entry.resolved || entry.activeConsumers > 0 || isScopeRetained(entry.scopeKey)) {
          continue;
        }
        evict(key, entry);
        evicted = true;
        break;
      }
      if (!evicted) {
        return;
      }
    }
  };

  const acquireEntry = (
    key: string,
    locate: () => Promise<T>,
    retain: boolean,
    scopeKey?: string,
  ): CacheEntry => {
    const cached = entries.get(key);
    if (cached) {
      entries.delete(key);
      entries.set(key, cached);
      if (scopeKey !== undefined) {
        cached.scopeKey = scopeKey;
      }
      if (retain) {
        cached.activeConsumers += 1;
      }
      return cached;
    }
    const pending = locate();
    const entry: CacheEntry = {
      pending,
      resolved: false,
      release: null,
      activeConsumers: retain ? 1 : 0,
      ...(scopeKey !== undefined ? { scopeKey } : {}),
    };
    entries.set(key, entry);
    enforceCapacity();
    void (async () => {
      try {
        const value = await pending;
        const release = input.onRetain?.(value) ?? null;
        if (entries.get(key) === entry) {
          entry.value = value;
          entry.resolved = true;
          entry.release = release;
        } else {
          release?.();
        }
      } catch {
        evict(key, entry);
      }
    })();
    return entry;
  };

  return {
    acquire(key, locate, scopeKey) {
      return acquireEntry(key, locate, false, scopeKey).pending;
    },
    acquireRetained(key, locate, scopeKey) {
      const entry = acquireEntry(key, locate, true, scopeKey);
      let released = false;
      return {
        promise: entry.pending,
        ...(entry.resolved ? { value: entry.value } : {}),
        release() {
          if (released) {
            return;
          }
          released = true;
          entry.activeConsumers = Math.max(0, entry.activeConsumers - 1);
          maybeEvictReleased(key, entry);
          enforceCapacity();
        },
      };
    },
    retainScope(scopeKey) {
      scopeCounts.set(scopeKey, (scopeCounts.get(scopeKey) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        const nextCount = (scopeCounts.get(scopeKey) ?? 1) - 1;
        if (nextCount > 0) {
          scopeCounts.set(scopeKey, nextCount);
          return;
        }
        scopeCounts.delete(scopeKey);
        if (input.evictOnRelease) {
          for (const [key, entry] of Array.from(entries.entries())) {
            if (entry.scopeKey === scopeKey && entry.activeConsumers === 0) {
              evict(key, entry);
            }
          }
        }
        enforceCapacity();
      };
    },
    peek(key) {
      const entry = entries.get(key);
      if (!entry?.resolved) {
        return undefined;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    size() {
      return entries.size;
    },
  };
}
