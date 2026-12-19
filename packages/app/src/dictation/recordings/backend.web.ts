import { parseDictationRecording, parseDictationSegments } from "./schema";
import type { DictationRecording, DictationRecordingBackend } from "./types";

const DEFAULT_DB_NAME = "paseo-dictation-recordings";
const DB_VERSION = 1;
const METADATA_STORE = "metadata";
const AUDIO_STORE = "audio";

interface AudioRecord {
  id: string;
  segments: string[];
}

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const idb = globalThis.indexedDB;
    if (!idb) {
      reject(new Error("IndexedDB is unavailable in this runtime."));
      return;
    }
    const request = idb.open(name, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(METADATA_STORE)) {
        db.createObjectStore(METADATA_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(AUDIO_STORE)) {
        db.createObjectStore(AUDIO_STORE, { keyPath: "id" });
      }
    };
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () =>
      reject(request.error ?? new Error("Failed to open dictation recordings IndexedDB.")),
    );
  });
}

/**
 * Runs `body` in one transaction. Its requests commit or fail together; the value
 * `body` returns is read once the transaction has committed.
 */
function transact<T>(
  db: IDBDatabase,
  storeNames: string[],
  mode: IDBTransactionMode,
  body: (transaction: IDBTransaction) => () => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeNames, mode);
    let read: () => T;
    try {
      read = body(transaction);
    } catch (error) {
      // A request that throws (an uncloneable value, say) must not let the others commit.
      transaction.abort();
      reject(error);
      return;
    }
    transaction.addEventListener("complete", () => resolve(read()));
    transaction.addEventListener("error", () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed.")),
    );
    transaction.addEventListener("abort", () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted.")),
    );
  });
}

function onSuccess<T>(request: IDBRequest<T>, handle: (result: T) => void): void {
  request.addEventListener("success", () => handle(request.result));
}

export function createDictationRecordingBackend(
  options: { databaseName?: string } = {},
): DictationRecordingBackend {
  const databaseName = options.databaseName ?? DEFAULT_DB_NAME;
  let dbPromise: Promise<IDBDatabase> | null = null;
  const db = () => {
    dbPromise ??= openDb(databaseName).catch((error: unknown) => {
      dbPromise = null;
      throw error;
    });
    return dbPromise;
  };

  return {
    async listMetadata() {
      return transact(await db(), [METADATA_STORE], "readonly", (transaction) => {
        let recordings: DictationRecording[] = [];
        onSuccess(transaction.objectStore(METADATA_STORE).getAll(), (values) => {
          recordings = values
            .map(parseDictationRecording)
            .filter((recording): recording is DictationRecording => recording !== null);
        });
        return () => recordings;
      });
    },
    async writeRecording(recording, segments) {
      const audio: AudioRecord = { id: recording.id, segments };
      await transact(await db(), [METADATA_STORE, AUDIO_STORE], "readwrite", (transaction) => {
        transaction.objectStore(AUDIO_STORE).put(audio);
        transaction.objectStore(METADATA_STORE).put(recording);
        return () => undefined;
      });
    },
    async updateMetadata(id, update) {
      return transact(await db(), [METADATA_STORE], "readwrite", (transaction) => {
        const store = transaction.objectStore(METADATA_STORE);
        let updated = false;
        onSuccess(store.get(id), (value) => {
          const current = parseDictationRecording(value);
          if (!current) {
            return;
          }
          store.put(update(current));
          updated = true;
        });
        return () => updated;
      });
    },
    async readSegments(id) {
      return transact(await db(), [AUDIO_STORE], "readonly", (transaction) => {
        let segments: string[] | null = null;
        onSuccess(transaction.objectStore(AUDIO_STORE).get(id), (value: unknown) => {
          const record = value as Partial<AudioRecord> | undefined;
          segments = record ? parseDictationSegments(record.segments) : null;
        });
        return () => segments;
      });
    },
    async remove(id) {
      await transact(await db(), [METADATA_STORE, AUDIO_STORE], "readwrite", (transaction) => {
        transaction.objectStore(METADATA_STORE).delete(id);
        transaction.objectStore(AUDIO_STORE).delete(id);
        return () => undefined;
      });
    },
    async removeUnfinished() {
      await transact(await db(), [METADATA_STORE, AUDIO_STORE], "readwrite", (transaction) => {
        const metadataStore = transaction.objectStore(METADATA_STORE);
        const audioStore = transaction.objectStore(AUDIO_STORE);
        let metadataKeys: IDBValidKey[] | null = null;
        let metadataValues: unknown[] | null = null;
        let audioKeys: IDBValidKey[] | null = null;
        const sweep = () => {
          if (!metadataKeys || !metadataValues || !audioKeys) {
            return;
          }
          // getAllKeys and getAll return the same records in the same key order.
          const values = metadataValues;
          const withAudio = new Set(audioKeys.map(String));
          const complete = new Set(
            metadataKeys
              .filter((_key, index) => parseDictationRecording(values[index]) !== null)
              .map(String)
              .filter((key) => withAudio.has(key)),
          );
          for (const key of metadataKeys) {
            if (!complete.has(String(key))) metadataStore.delete(key);
          }
          for (const key of audioKeys) {
            if (!complete.has(String(key))) audioStore.delete(key);
          }
        };
        onSuccess(metadataStore.getAllKeys(), (keys) => {
          metadataKeys = keys;
          sweep();
        });
        onSuccess(metadataStore.getAll(), (values) => {
          metadataValues = values;
          sweep();
        });
        onSuccess(audioStore.getAllKeys(), (keys) => {
          audioKeys = keys;
          sweep();
        });
        return () => undefined;
      });
    },
  };
}
