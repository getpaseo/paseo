import { Buffer } from "buffer";
import type {
  DictationRecording,
  DictationRecordingBackend,
  DictationRecordingOutcome,
} from "./types";

// Each recording is 16 kHz mono PCM16, about 1.9 MB per minute.
export const MAX_DICTATION_RECORDINGS = 20;
const PCM_BYTES_PER_SECOND = 16_000 * 2;

export function pcmDurationMs(segments: string[]): number {
  let bytes = 0;
  for (const segment of segments) {
    bytes += Buffer.byteLength(segment, "base64");
  }
  return Math.round((bytes / PCM_BYTES_PER_SECOND) * 1000);
}

export interface DictationRecordingStore {
  /** Newest first. */
  list(): Promise<DictationRecording[]>;
  save(input: { id: string; createdAt: number; segments: string[] }): Promise<void>;
  setOutcome(id: string, outcome: DictationRecordingOutcome): Promise<void>;
  loadSegments(id: string): Promise<string[] | null>;
  remove(id: string): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export function createDictationRecordingStore(
  backend: DictationRecordingBackend,
  options: { maxRecordings?: number } = {},
): DictationRecordingStore {
  const maxRecordings = options.maxRecordings ?? MAX_DICTATION_RECORDINGS;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  // Operations run one at a time, so a late outcome cannot interleave with a removal,
  // and the first one clears whatever an interrupted save left behind.
  let queue: Promise<unknown> = Promise.resolve();
  let recovered = false;
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(async () => {
      if (!recovered) {
        await backend.removeUnfinished();
        recovered = true;
      }
      return operation();
    });
    queue = next.catch(() => undefined);
    return next;
  };

  const listNewestFirst = async () => {
    const recordings = await backend.listMetadata();
    return recordings.sort((a, b) => b.createdAt - a.createdAt);
  };

  return {
    list: () => serialize(listNewestFirst),
    async save({ id, createdAt, segments }) {
      await serialize(async () => {
        await backend.writeRecording(
          { id, createdAt, durationMs: pcmDurationMs(segments), outcome: { kind: "pending" } },
          segments,
        );
        const expired = (await listNewestFirst()).slice(maxRecordings);
        for (const recording of expired) {
          await backend.remove(recording.id);
        }
      });
      notify();
    },
    async setOutcome(id, outcome) {
      const updated = await serialize(() =>
        backend.updateMetadata(id, (recording) => ({ ...recording, outcome })),
      );
      if (updated) {
        notify();
      }
    },
    loadSegments: (id) => serialize(() => backend.readSegments(id)),
    async remove(id) {
      await serialize(() => backend.remove(id));
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
