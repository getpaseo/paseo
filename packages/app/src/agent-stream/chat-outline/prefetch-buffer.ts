import { TIMELINE_PROMPT_JUMP_PAGE_SIZE } from "@/timeline/timeline-sync-plan";

const MAX_PREFETCHED_PAGES = 4;

export interface OutlinePrefetchBuffer<TPage> {
  hasBuffered(epoch: string, seq: number): boolean;
  touch(epoch: string, seq: number): boolean;
  take(epoch: string, seq: number): TPage | null;
  deleteBuffered(epoch: string, seq: number): void;
  getInFlight(epoch: string, seq: number): Promise<TPage> | undefined;
  start(epoch: string, seq: number, create: () => Promise<TPage>): void;
  getVersion(): number;
  clear(): void;
}

function buildPrefetchKey(epoch: string, seq: number): string {
  return `${epoch}:${seq}:${TIMELINE_PROMPT_JUMP_PAGE_SIZE}`;
}

function writeLru<TPage>(cache: Map<string, TPage>, key: string, page: TPage): void {
  cache.delete(key);
  cache.set(key, page);
  while (cache.size > MAX_PREFETCHED_PAGES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

/**
 * Per-chat bounded LRU buffer for speculative outline jump pages. Clearing bumps the version so
 * late resolutions from before a chat switch, epoch change, rewind, or unmount never repopulate
 * either map.
 */
export function createOutlinePrefetchBuffer<TPage>(): OutlinePrefetchBuffer<TPage> {
  const buffered = new Map<string, TPage>();
  const inFlight = new Map<string, Promise<TPage>>();
  let version = 0;

  return {
    hasBuffered(epoch, seq) {
      return buffered.has(buildPrefetchKey(epoch, seq));
    },
    touch(epoch, seq) {
      const key = buildPrefetchKey(epoch, seq);
      const page = buffered.get(key);
      if (page === undefined) return false;
      writeLru(buffered, key, page);
      return true;
    },
    take(epoch, seq) {
      const key = buildPrefetchKey(epoch, seq);
      const page = buffered.get(key);
      if (page === undefined) return null;
      buffered.delete(key);
      return page;
    },
    deleteBuffered(epoch, seq) {
      buffered.delete(buildPrefetchKey(epoch, seq));
    },
    getInFlight(epoch, seq) {
      return inFlight.get(buildPrefetchKey(epoch, seq));
    },
    start(epoch, seq, create) {
      const key = buildPrefetchKey(epoch, seq);
      if (this.touch(epoch, seq) || inFlight.has(key)) return;
      const startVersion = version;
      const promise = create();
      inFlight.set(key, promise);
      void promise.then(
        (page) => {
          if (startVersion !== version) return undefined;
          if (inFlight.get(key) === promise) inFlight.delete(key);
          writeLru(buffered, key, page);
          return undefined;
        },
        () => {
          if (startVersion !== version) return undefined;
          if (inFlight.get(key) === promise) inFlight.delete(key);
          return undefined;
        },
      );
    },
    getVersion() {
      return version;
    },
    clear() {
      version += 1;
      buffered.clear();
      inFlight.clear();
    },
  };
}
