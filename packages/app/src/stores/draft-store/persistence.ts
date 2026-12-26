import type { PersistStorage, StorageValue } from "zustand/middleware";
import { z } from "zod";
import { PersistedDraftStoreSchema } from "./migration";
import { countOwnKeys, isCanonicalDraftRecord } from "./state";

export const DRAFT_PERSIST_INTERVAL_MS = 200;
export interface PersistenceScheduler {
  now: () => number;
  schedule: (callback: () => void, delayMs: number) => unknown;
  cancel: (handle: unknown) => void;
}

export interface DraftPersistStorage<T> extends PersistStorage<T> {
  flush: () => Promise<void>;
}

const SIMPLE_JSON_KEY_RE = /^[a-zA-Z0-9_.:/-]+$/;
const MAX_ESCAPED_KEYS_CACHE_SIZE = 4096;

/**
 * Validates draft store writes incrementally by caching validated immutable
 * draft records by object identity and using a fast structural check for
 * canonical records. Disk reads continue to use `PersistedDraftStoreSchema`.
 */
export function createDraftPersistWriteSchema() {
  const validatedRecords = new WeakSet<object>();
  let lastValidatedDrafts: Record<string, unknown> | undefined;

  const validateRecord = (record: unknown): boolean => {
    if (typeof record !== "object" || record === null) {
      return false;
    }
    if (validatedRecords.has(record)) {
      return true;
    }
    if (
      isCanonicalDraftRecord(record) ||
      PersistedDraftStoreSchema.safeParse({ createModalDraft: record }).success
    ) {
      validatedRecords.add(record);
      return true;
    }
    return false;
  };

  return z.unknown().transform((value, ctx) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      ctx.addIssue({ code: "custom", message: "Expected draft store state object" });
      return z.NEVER;
    }
    const obj = value as Record<string, unknown>;
    let expectedKeys = 0;
    let drafts: Record<string, unknown> | undefined;

    if (Object.prototype.hasOwnProperty.call(obj, "drafts")) {
      expectedKeys += 1;
      if (obj.drafts !== undefined) {
        if (typeof obj.drafts !== "object" || obj.drafts === null || Array.isArray(obj.drafts)) {
          ctx.addIssue({ code: "custom", path: ["drafts"], message: "Expected drafts record" });
          return z.NEVER;
        }
        drafts = obj.drafts as Record<string, unknown>;
      }
    }

    if (Object.prototype.hasOwnProperty.call(obj, "createModalDraft")) {
      expectedKeys += 1;
      const modal = obj.createModalDraft;
      if (modal !== undefined && modal !== null && !validateRecord(modal)) {
        ctx.addIssue({
          code: "custom",
          path: ["createModalDraft"],
          message: "Invalid createModalDraft record",
        });
        return z.NEVER;
      }
    }

    if (countOwnKeys(obj) !== expectedKeys) {
      ctx.addIssue({ code: "custom", message: "Unrecognized keys in draft store state" });
      return z.NEVER;
    }

    if (drafts !== undefined && drafts !== lastValidatedDrafts) {
      for (const key in drafts) {
        if (!Object.prototype.hasOwnProperty.call(drafts, key)) continue;
        if (!validateRecord(drafts[key])) {
          ctx.addIssue({
            code: "custom",
            path: ["drafts", key],
            message: "Invalid draft record",
          });
          return z.NEVER;
        }
      }
      lastValidatedDrafts = drafts;
    }

    return obj as z.infer<typeof PersistedDraftStoreSchema>;
  });
}

/**
 * Serializes the persisted draft envelope while caching JSON encoding per
 * immutable draft record object identity and reusing the full `drafts` JSON
 * fragment when only `createModalDraft` changed.
 */
export function createDraftPersistSerializer() {
  const serializedRecords = new WeakMap<object, string>();
  const escapedKeys = new Map<string, string>();
  let lastDrafts: Record<string, unknown> | undefined;
  let lastDraftsJson = "";

  const encodeKey = (key: string): string => {
    if (SIMPLE_JSON_KEY_RE.test(key)) {
      return `"${key}":`;
    }
    let encoded = escapedKeys.get(key);
    if (encoded === undefined) {
      if (escapedKeys.size >= MAX_ESCAPED_KEYS_CACHE_SIZE) {
        escapedKeys.clear();
      }
      encoded = `${JSON.stringify(key)}:`;
      escapedKeys.set(key, encoded);
    }
    return encoded;
  };

  const encodeRecord = (record: object): string => {
    let json = serializedRecords.get(record);
    if (json === undefined) {
      json = JSON.stringify(record);
      serializedRecords.set(record, json);
    }
    return json;
  };

  return (value: StorageValue<z.infer<typeof PersistedDraftStoreSchema>>): string => {
    const { state, version } = value;
    const { drafts, createModalDraft } = state;

    let draftsField = "";
    if (drafts !== undefined) {
      if (drafts !== lastDrafts) {
        const entries: string[] = [];
        for (const key in drafts) {
          if (!Object.prototype.hasOwnProperty.call(drafts, key)) continue;
          const record = drafts[key];
          if (record === undefined) continue;
          const json =
            typeof record === "object" && record !== null
              ? encodeRecord(record)
              : JSON.stringify(record);
          entries.push(encodeKey(key) + json);
        }
        lastDraftsJson = entries.join(",");
        lastDrafts = drafts;
      }
      draftsField = `"drafts":{${lastDraftsJson}}`;
    }

    let modalField = "";
    if (createModalDraft !== undefined) {
      const modalJson = createModalDraft === null ? "null" : encodeRecord(createModalDraft);
      modalField = `"createModalDraft":${modalJson}`;
    }

    const stateBody =
      draftsField && modalField ? `${draftsField},${modalField}` : draftsField || modalField;
    const versionField = version === undefined ? "" : `,"version":${version}`;
    return `{"state":{${stateBody}}${versionField}}`;
  };
}

let nextSystemTimerId = 0;
const systemTimers = new Map<number, ReturnType<typeof setTimeout>>();
const systemScheduler: PersistenceScheduler = {
  now: Date.now,
  schedule: (callback, delayMs) => {
    const id = nextSystemTimerId++;
    systemTimers.set(
      id,
      setTimeout(() => {
        systemTimers.delete(id);
        callback();
      }, delayMs),
    );
    return id;
  },
  cancel: (handle) => {
    if (typeof handle !== "number") return;
    const timer = systemTimers.get(handle);
    if (timer === undefined) return;
    clearTimeout(timer);
    systemTimers.delete(handle);
  },
};

export function createDraftPersistStorage<T>(
  storage: PersistStorage<T>,
  scheduler?: PersistenceScheduler,
): DraftPersistStorage<T>;
export function createDraftPersistStorage<T>(
  storage: PersistStorage<T> | undefined,
  scheduler?: PersistenceScheduler,
): DraftPersistStorage<T> | undefined;
export function createDraftPersistStorage<T>(
  storage: PersistStorage<T> | undefined,
  scheduler: PersistenceScheduler = systemScheduler,
): DraftPersistStorage<T> | undefined {
  if (!storage) {
    return undefined;
  }

  let pending: { name: string; value: Parameters<typeof storage.setItem>[1] } | null = null;
  let timer: unknown = null;
  let lastWriteAt = -Infinity;

  const cancelTimer = () => {
    if (timer !== null) {
      scheduler.cancel(timer);
      timer = null;
    }
  };
  const flush = async (): Promise<void> => {
    cancelTimer();
    const write = pending;
    pending = null;
    if (!write) {
      return;
    }
    lastWriteAt = scheduler.now();
    try {
      await storage.setItem(write.name, write.value);
    } catch (error) {
      console.warn("[DraftStore] Failed to persist draft checkpoint", error);
    }
  };

  return {
    getItem: (name) => storage.getItem(name),
    setItem: (name, value) => {
      pending = { name, value };
      const delay = DRAFT_PERSIST_INTERVAL_MS - (scheduler.now() - lastWriteAt);
      if (delay <= 0) {
        return flush();
      }
      timer ??= scheduler.schedule(() => {
        void flush();
      }, delay);
    },
    removeItem: (name) => {
      cancelTimer();
      pending = null;
      lastWriteAt = scheduler.now();
      return storage.removeItem(name);
    },
    flush,
  };
}
