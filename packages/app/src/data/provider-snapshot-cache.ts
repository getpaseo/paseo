import AsyncStorage from "@react-native-async-storage/async-storage";
import { Buffer } from "buffer";
import {
  normalizeAgentModelCatalog,
  type ProviderSnapshotEntry,
} from "@getpaseo/protocol/agent-types";
import {
  expandProviderSnapshot,
  type CompactProviderSnapshot,
} from "@getpaseo/protocol/provider-snapshot-codec";
import { CompactProviderSnapshotSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";
import type { GetProvidersSnapshotResponseMessage } from "@getpaseo/protocol/messages";
type SnapshotPayload = GetProvidersSnapshotResponseMessage["payload"];

const CACHE_VERSION = 2;
const CACHE_KEY_PREFIX = "@paseo/provider-snapshot/v2";
const CACHE_INDEX_VERSION = 3;
const CACHE_INDEX_KEY = "@paseo/provider-snapshot-index/v3";
const DEFAULT_MAX_CACHE_BYTES = 4 * 1024 * 1024;
// Bodies outlive the catalogs they described until the byte budget evicts them. Naming only
// the most recently confirmed keeps a request far smaller than the body it can save.
const MAX_KNOWN_HASHES = 16;

interface ProviderSnapshotStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
  multiGet(keys: readonly string[]): Promise<ReadonlyArray<readonly [string, string | null]>>;
  multiRemove(keys: readonly string[]): Promise<void>;
}

interface ProviderSnapshotCacheOptions {
  maxBytes?: number;
}

interface StoredProviderSnapshot {
  version: typeof CACHE_VERSION;
  hash: string;
  generatedAt: string;
  compactSnapshot?: CompactProviderSnapshot;
  fetchedAt?: Record<string, string>;
}

interface ProviderSnapshotIndexEntry {
  key: string;
  bytes: number;
  writtenAt: string;
  // A directory association names the body it depends on.
  body?: string;
}

const ProviderSnapshotIndexSchema = z.object({
  version: z.literal(CACHE_INDEX_VERSION),
  entries: z.array(
    z.object({
      key: z.string(),
      bytes: z.number(),
      writtenAt: z.string(),
      body: z.string().optional(),
    }),
  ),
});

const StoredProviderSnapshotSchema: z.ZodType<StoredProviderSnapshot> = z.strictObject({
  version: z.literal(CACHE_VERSION),
  hash: z.string(),
  generatedAt: z.string().datetime({ offset: true }),
  compactSnapshot: CompactProviderSnapshotSchema.optional(),
  fetchedAt: z.record(z.string(), z.string()).optional(),
});

export interface CachedProviderSnapshot extends StoredProviderSnapshot {
  compactSnapshot: CompactProviderSnapshot;
  entries: ProviderSnapshotEntry[];
}

export interface ProviderSnapshotCache {
  read(serverId: string, cwd: string | null): Promise<CachedProviderSnapshot | null>;
  readHash(serverId: string, hash: string): Promise<CachedProviderSnapshot | null>;
  /** Hashes of the bodies held for a server, most recently confirmed first. */
  knownHashes(serverId: string): Promise<string[]>;
  materialize(serverId: string, snapshot: SnapshotPayload): Promise<SnapshotPayload>;
  write(input: {
    serverId: string;
    cwd: string | null;
    hash: string;
    generatedAt: string;
    compactSnapshot: CompactProviderSnapshot;
    fetchedAt?: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<void>;
}

class ProviderSnapshotCacheMissError extends Error {
  constructor() {
    super("Daemon returned not-modified without a cached provider snapshot");
    this.name = "ProviderSnapshotCacheMissError";
  }
}

// COMPAT(duplicateModelCatalog): added in v0.8.1, remove after 2027-03-14 once
// the daemon floor is v0.8.1 and pre-fix cached catalogs are no longer supported.
// Keep the original compact body/hash: normalization belongs to its decoded view.
function normalizeCatalogs(entries: ProviderSnapshotEntry[]): ProviderSnapshotEntry[] {
  return entries.map((entry) => {
    if (!entry.models) return entry;
    const models = normalizeAgentModelCatalog(entry.models);
    return models === entry.models ? entry : { ...entry, models };
  });
}

function cacheKey(serverId: string, cwd: string | null): string {
  return `${CACHE_KEY_PREFIX}:${JSON.stringify([serverId, "cwd", cwd])}`;
}

function bodyKey(serverId: string, hash: string): string {
  return `${CACHE_KEY_PREFIX}:${JSON.stringify([serverId, "hash", hash])}`;
}

function storedBytes(key: string, value: string): number {
  return Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");
}

const CacheKeySchema = z.tuple([z.string(), z.enum(["cwd", "hash"]), z.string().nullable()]);

function decodeCacheKey(key: string) {
  return CacheKeySchema.parse(JSON.parse(key.slice(CACHE_KEY_PREFIX.length + 1)));
}

// Timestamps and keys are machine strings: code-unit order is the intended order, and it spares
// a collator call per comparison.
function oldestFirst(left: ProviderSnapshotIndexEntry, right: ProviderSnapshotIndexEntry): number {
  if (left.writtenAt !== right.writtenAt) return left.writtenAt < right.writtenAt ? -1 : 1;
  // References must be evicted before equally recent bodies, regardless of key encoding.
  const leftIsReference = left.body !== undefined;
  if (leftIsReference !== (right.body !== undefined)) return leftIsReference ? -1 : 1;
  if (left.key === right.key) return 0;
  return left.key < right.key ? -1 : 1;
}

function parseStoredIndex(value: string | null): ProviderSnapshotIndexEntry[] {
  if (value === null) return [];
  try {
    const result = ProviderSnapshotIndexSchema.safeParse(JSON.parse(value));
    return result.success ? result.data.entries : [];
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return [];
  }
}

function parseStoredProviderSnapshot(key: string, value: string): StoredProviderSnapshot | null {
  const parsed: unknown = JSON.parse(value);
  const result = StoredProviderSnapshotSchema.safeParse(parsed);
  if (!result.success) return null;
  const [, kind, identity] = decodeCacheKey(key);
  const stored = result.data;
  if (kind === "hash") return stored.compactSnapshot && identity === stored.hash ? stored : null;
  return stored.compactSnapshot ? null : stored;
}

type AdmittedIndexEntry = ProviderSnapshotIndexEntry & { value?: string };

function partitionStorageKeys(allKeys: readonly string[]): {
  legacyKeys: string[];
  keys: string[];
  hasStoredIndex: boolean;
} {
  const cacheKeyPrefix = `${CACHE_KEY_PREFIX}:`;
  // COMPAT(providerSnapshotCache): added in v0.7.2, remove legacy cleanup after 2027-03-06.
  const legacyKeys: string[] = [];
  const keys: string[] = [];
  let hasStoredIndex = false;
  for (let i = 0; i < allKeys.length; i++) {
    const key = allKeys[i]!;
    if (key.startsWith(cacheKeyPrefix)) {
      keys.push(key);
    } else if (key === CACHE_INDEX_KEY) {
      hasStoredIndex = true;
    } else if (
      key.startsWith("@paseo/provider-snapshot/v1:") ||
      key === "@paseo/provider-snapshot-index/v1" ||
      key === "@paseo/provider-snapshot-index/v2"
    ) {
      legacyKeys.push(key);
    }
  }
  return { legacyKeys, keys, hasStoredIndex };
}

function appendUnindexedEntries(
  values: ReadonlyArray<readonly [string, string | null]>,
  entries: ProviderSnapshotIndexEntry[],
  entriesByKey: Map<string, ProviderSnapshotIndexEntry>,
  markRemoved: (key: string) => void,
): void {
  for (const [key, value] of values) {
    if (value === null) continue;
    try {
      const stored = parseStoredProviderSnapshot(key, value);
      if (!stored) {
        markRemoved(key);
        continue;
      }
      const [serverId, kind] = decodeCacheKey(key);
      const entry: ProviderSnapshotIndexEntry = {
        key,
        bytes: storedBytes(key, value),
        writtenAt: stored.generatedAt,
        ...(kind === "cwd" ? { body: bodyKey(serverId, stored.hash) } : {}),
      };
      entries.push(entry);
      if (!entriesByKey.has(key)) entriesByKey.set(key, entry);
    } catch (error) {
      if (
        !(error instanceof SyntaxError) &&
        !(error instanceof RangeError) &&
        !(error instanceof z.ZodError)
      )
        throw error;
      markRemoved(key);
    }
  }
}

function evictSortedEntriesToBudget(
  retainedEntries: ProviderSnapshotIndexEntry[],
  maxBytes: number,
  keysToRemove: string[],
): ProviderSnapshotIndexEntry[] {
  let totalBytes = 0;
  for (let i = 0; i < retainedEntries.length; i++) {
    totalBytes += retainedEntries[i]!.bytes;
  }
  let evictCount = 0;
  while (totalBytes > maxBytes && evictCount < retainedEntries.length) {
    const evicted = retainedEntries[evictCount]!;
    evictCount += 1;
    totalBytes -= evicted.bytes;
    keysToRemove.push(evicted.key);
  }
  return evictCount > 0 ? retainedEntries.slice(evictCount) : retainedEntries;
}

function prepareSnapshotRecord(
  recordKey: string,
  record: StoredProviderSnapshot,
): ProviderSnapshotIndexEntry & { value: string } {
  const value = JSON.stringify(record);
  return {
    key: recordKey,
    bytes: storedBytes(recordKey, value),
    writtenAt: record.generatedAt,
    value,
  };
}

function selectAdmittedEntries(
  incoming: AdmittedIndexEntry,
  body: AdmittedIndexEntry | undefined,
  maxBytes: number,
  generatedAt: string,
): { admitted: AdmittedIndexEntry[]; admittedBytes: number } {
  if (!body) {
    return incoming.bytes > maxBytes
      ? { admitted: [], admittedBytes: 0 }
      : { admitted: [incoming], admittedBytes: incoming.bytes };
  }
  const combinedBytes = body.bytes + incoming.bytes;
  if (combinedBytes > maxBytes) {
    return body.bytes <= maxBytes
      ? { admitted: [body], admittedBytes: body.bytes }
      : { admitted: [], admittedBytes: 0 };
  }
  return {
    admitted: [
      {
        ...body,
        writtenAt: body.writtenAt > generatedAt ? body.writtenAt : generatedAt,
      },
      incoming,
    ],
    admittedBytes: combinedBytes,
  };
}

function collectReplacedRemovals(
  key: string,
  requiredBodyKey: string | undefined,
  admitted: readonly AdmittedIndexEntry[],
): string[] {
  const admittedKey0 = admitted[0]?.key;
  const admittedKey1 = admitted[1]?.key;
  const keysToRemove: string[] = [];
  if (key !== admittedKey0 && key !== admittedKey1) {
    keysToRemove.push(key);
  }
  if (
    requiredBodyKey !== undefined &&
    requiredBodyKey !== key &&
    requiredBodyKey !== admittedKey0 &&
    requiredBodyKey !== admittedKey1
  ) {
    keysToRemove.push(requiredBodyKey);
  }
  return keysToRemove;
}

function collectBudgetEvictions(input: {
  currentIndex: readonly ProviderSnapshotIndexEntry[];
  indexSorted: readonly ProviderSnapshotIndexEntry[] | null;
  indexHasDuplicateKeys: boolean;
  key: string;
  requiredBodyKey: string | undefined;
  projectedBytes: number;
  maxBytes: number;
  keysToRemove: string[];
}): { evictedKeys: Set<string> | null; evictStop: number; projectedBytes: number } {
  let { projectedBytes } = input;
  if (projectedBytes <= input.maxBytes) {
    return { evictedKeys: null, evictStop: 0, projectedBytes };
  }
  const evictedKeys = new Set<string>();
  let evictStop = 0;
  const candidates =
    input.indexSorted !== null && !input.indexHasDuplicateKeys
      ? input.indexSorted
      : input.currentIndex
          .filter((entry) => entry.key !== input.key && entry.key !== input.requiredBodyKey)
          .sort(oldestFirst);
  const usingSortedView = input.indexSorted !== null && !input.indexHasDuplicateKeys;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (usingSortedView && (candidate.key === input.key || candidate.key === input.requiredBodyKey))
      continue;
    projectedBytes -= candidate.bytes;
    input.keysToRemove.push(candidate.key);
    evictedKeys.add(candidate.key);
    if (usingSortedView) evictStop = i + 1;
    if (projectedBytes <= input.maxBytes) break;
  }
  return { evictedKeys, evictStop, projectedBytes };
}

function buildNextIndexEntries(
  currentIndex: readonly ProviderSnapshotIndexEntry[],
  key: string,
  requiredBodyKey: string | undefined,
  evictedKeys: Set<string> | null,
  admittedEntries: readonly ProviderSnapshotIndexEntry[],
  skipFilter: boolean,
): ProviderSnapshotIndexEntry[] {
  const nextIndex: ProviderSnapshotIndexEntry[] = [];
  if (skipFilter) {
    for (let i = 0; i < currentIndex.length; i++) {
      nextIndex.push(currentIndex[i]!);
    }
  } else {
    for (let i = 0; i < currentIndex.length; i++) {
      const entry = currentIndex[i]!;
      if (
        entry.key === key ||
        entry.key === requiredBodyKey ||
        (evictedKeys !== null && evictedKeys.has(entry.key))
      ) {
        continue;
      }
      nextIndex.push(entry);
    }
  }
  for (let i = 0; i < admittedEntries.length; i++) {
    nextIndex.push(admittedEntries[i]!);
  }
  return nextIndex;
}

function mergeSortedIndex(
  sorted: readonly ProviderSnapshotIndexEntry[],
  startIndex: number,
  skipKey1: string,
  skipKey2: string | undefined,
  admitted: readonly ProviderSnapshotIndexEntry[],
): ProviderSnapshotIndexEntry[] {
  let insert0: ProviderSnapshotIndexEntry | undefined;
  let insert1: ProviderSnapshotIndexEntry | undefined;
  if (admitted.length === 1) {
    insert0 = admitted[0];
  } else if (admitted.length === 2) {
    const first = admitted[0]!;
    const second = admitted[1]!;
    if (oldestFirst(first, second) <= 0) {
      insert0 = first;
      insert1 = second;
    } else {
      insert0 = second;
      insert1 = first;
    }
  }

  const nextSorted: ProviderSnapshotIndexEntry[] = [];
  for (let i = startIndex; i < sorted.length; i++) {
    const entry = sorted[i]!;
    if (entry.key === skipKey1 || entry.key === skipKey2) continue;
    if (insert0 !== undefined && oldestFirst(insert0, entry) <= 0) {
      nextSorted.push(insert0);
      insert0 = insert1;
      insert1 = undefined;
      if (insert0 !== undefined && oldestFirst(insert0, entry) <= 0) {
        nextSorted.push(insert0);
        insert0 = undefined;
      }
    }
    nextSorted.push(entry);
  }
  if (insert0 !== undefined) nextSorted.push(insert0);
  if (insert1 !== undefined) nextSorted.push(insert1);
  return nextSorted;
}

export function createProviderSnapshotCache(
  storage: ProviderSnapshotStorage,
  options: ProviderSnapshotCacheOptions = {},
): ProviderSnapshotCache {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES;
  let index: ProviderSnapshotIndexEntry[] | null = null;
  const indexByKey = new Map<string, ProviderSnapshotIndexEntry>();
  let indexSorted: ProviderSnapshotIndexEntry[] | null = null;
  let indexTotalBytes = 0;
  let indexHasDuplicateKeys = false;
  // The index value last read from or written to storage.
  let storedIndex: string | null = null;
  let operationQueue = Promise.resolve();
  const bodies = new Map<string, CachedProviderSnapshot>();

  function resetIndexState(): void {
    index = null;
    indexByKey.clear();
    indexSorted = null;
    indexTotalBytes = 0;
    indexHasDuplicateKeys = false;
  }

  function rebuildIndexMetadata(
    entries: readonly ProviderSnapshotIndexEntry[],
    alreadySorted: boolean,
  ): void {
    indexByKey.clear();
    let totalBytes = 0;
    let hasDuplicateKeys = false;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      totalBytes += entry.bytes;
      if (indexByKey.has(entry.key)) hasDuplicateKeys = true;
      else indexByKey.set(entry.key, entry);
    }
    indexTotalBytes = totalBytes;
    indexHasDuplicateKeys = hasDuplicateKeys;
    indexSorted = alreadySorted && !hasDuplicateKeys ? entries.slice() : null;
  }

  // The stored index spares a restart from reading every snapshot to learn its size and age.
  // Storage keys stay the authority on what exists: an indexed key that is gone is dropped, and
  // a stored key the index does not list is read and measured here.
  async function commitIndex(
    entries: ProviderSnapshotIndexEntry[],
    metadata?: {
      alreadySorted?: boolean;
      sorted?: ProviderSnapshotIndexEntry[] | null;
      totalBytes?: number;
      hasDuplicateKeys?: boolean;
      removedKeys?: readonly string[];
      addedEntries?: readonly ProviderSnapshotIndexEntry[];
    },
  ): Promise<void> {
    const serialized = JSON.stringify({ version: CACHE_INDEX_VERSION, entries });
    if (serialized !== storedIndex) {
      await storage.setItem(CACHE_INDEX_KEY, serialized);
      storedIndex = serialized;
    }
    index = entries;
    if (metadata?.totalBytes !== undefined && metadata.hasDuplicateKeys === false) {
      if (metadata.removedKeys) {
        for (let i = 0; i < metadata.removedKeys.length; i++) {
          indexByKey.delete(metadata.removedKeys[i]!);
        }
      }
      if (metadata.addedEntries) {
        for (let i = 0; i < metadata.addedEntries.length; i++) {
          const entry = metadata.addedEntries[i]!;
          indexByKey.set(entry.key, entry);
        }
      }
      indexTotalBytes = metadata.totalBytes;
      indexHasDuplicateKeys = false;
      indexSorted = metadata.sorted ?? null;
    } else {
      rebuildIndexMetadata(entries, metadata?.alreadySorted ?? false);
    }
  }

  async function reconcileCache(): Promise<void> {
    const { legacyKeys, keys, hasStoredIndex } = partitionStorageKeys(await storage.getAllKeys());
    if (legacyKeys.length) await storage.multiRemove(legacyKeys);
    storedIndex = hasStoredIndex ? await storage.getItem(CACHE_INDEX_KEY) : null;
    const storedKeys = new Set(keys);
    const parsedEntries = parseStoredIndex(storedIndex);
    const entries: ProviderSnapshotIndexEntry[] = [];
    const entriesByKey = new Map<string, ProviderSnapshotIndexEntry>();
    for (let i = 0; i < parsedEntries.length; i++) {
      const entry = parsedEntries[i]!;
      if (!storedKeys.has(entry.key)) continue;
      entries.push(entry);
      if (!entriesByKey.has(entry.key)) entriesByKey.set(entry.key, entry);
    }
    const unindexedKeys: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (!entriesByKey.has(key)) unindexedKeys.push(key);
    }
    const values = unindexedKeys.length > 0 ? await storage.multiGet(unindexedKeys) : [];
    const keysToRemove: string[] = [];
    const removedKeys = new Set<string>();
    const markRemoved = (removedKey: string) => {
      keysToRemove.push(removedKey);
      removedKeys.add(removedKey);
    };
    appendUnindexedEntries(values, entries, entriesByKey, markRemoved);

    // Reconstruct the dependency ordering before applying a possibly smaller budget.
    for (let i = 0; i < entries.length; i++) {
      const reference = entries[i]!;
      if (reference.body === undefined) continue;
      const body = entriesByKey.get(reference.body);
      if (!body) markRemoved(reference.key);
      else if (body.writtenAt < reference.writtenAt) body.writtenAt = reference.writtenAt;
    }
    const retainedEntries =
      removedKeys.size > 0
        ? entries.filter((entry) => !removedKeys.has(entry.key)).sort(oldestFirst)
        : entries.sort(oldestFirst);
    const finalEntries = evictSortedEntriesToBudget(retainedEntries, maxBytes, keysToRemove);
    if (keysToRemove.length > 0) {
      for (const removedKey of keysToRemove) bodies.delete(removedKey);
      await storage.multiRemove(keysToRemove);
    }
    await commitIndex(finalEntries, { alreadySorted: true });
  }

  async function ensureCacheIndex(): Promise<ProviderSnapshotIndexEntry[]> {
    if (index === null) await reconcileCache();
    if (index === null) throw new Error("Provider snapshot cache reconciliation failed");
    return index;
  }

  async function runSerialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = operationQueue.then(operation);
    operationQueue = result.then(
      () => undefined,
      () => {
        resetIndexState();
      },
    );
    return result;
  }

  function computeProjectedBytes(
    currentIndex: readonly ProviderSnapshotIndexEntry[],
    key: string,
    requiredBodyKey: string | undefined,
    existingKeyEntry: ProviderSnapshotIndexEntry | undefined,
    existingBodyEntry: ProviderSnapshotIndexEntry | undefined,
    admittedBytes: number,
  ): number {
    if (!indexHasDuplicateKeys) {
      return (
        indexTotalBytes -
        (existingKeyEntry?.bytes ?? 0) -
        (existingBodyEntry?.bytes ?? 0) +
        admittedBytes
      );
    }
    let retainedBytes = 0;
    for (let i = 0; i < currentIndex.length; i++) {
      const entry = currentIndex[i]!;
      if (entry.key !== key && entry.key !== requiredBodyKey) retainedBytes += entry.bytes;
    }
    return retainedBytes + admittedBytes;
  }

  async function writeRecord(
    key: string,
    input: StoredProviderSnapshot,
    requiredBody?: { key: string; input: StoredProviderSnapshot },
  ): Promise<void> {
    const currentIndex = await ensureCacheIndex();
    const requiredBodyKey = requiredBody?.key;
    const incoming = { ...prepareSnapshotRecord(key, input), body: requiredBodyKey };
    // The index is committed last: membership proves a body was stored. Reusing it
    // needs only its byte count, not another parse, expansion, or storage write.
    const body = requiredBody
      ? (indexByKey.get(requiredBody.key) ??
        prepareSnapshotRecord(requiredBody.key, requiredBody.input))
      : undefined;
    const { admitted, admittedBytes } = selectAdmittedEntries(
      incoming,
      body,
      maxBytes,
      input.generatedAt,
    );
    const keysToRemove = collectReplacedRemovals(key, requiredBodyKey, admitted);
    const existingKeyEntry = indexByKey.get(key);
    const existingBodyEntry =
      requiredBodyKey !== undefined && requiredBodyKey !== key
        ? indexByKey.get(requiredBodyKey)
        : undefined;
    const initialProjectedBytes = computeProjectedBytes(
      currentIndex,
      key,
      requiredBodyKey,
      existingKeyEntry,
      existingBodyEntry,
      admittedBytes,
    );
    const { evictedKeys, evictStop, projectedBytes } = collectBudgetEvictions({
      currentIndex,
      indexSorted,
      indexHasDuplicateKeys,
      key,
      requiredBodyKey,
      projectedBytes: initialProjectedBytes,
      maxBytes,
      keysToRemove,
    });

    if (keysToRemove.length > 0) {
      for (const removedKey of keysToRemove) bodies.delete(removedKey);
      await storage.multiRemove(keysToRemove);
    }
    // Body, then reference, then index. A failed write can leave a reusable
    // orphan body; reconciliation never retains a reference without its body.
    for (const entry of admitted) {
      if (entry.value !== undefined) await storage.setItem(entry.key, entry.value);
    }

    const admittedEntries: ProviderSnapshotIndexEntry[] = [];
    for (let i = 0; i < admitted.length; i++) {
      const { value: _value, ...entry } = admitted[i]!;
      admittedEntries.push(entry);
    }
    const skipFilter =
      existingKeyEntry === undefined &&
      existingBodyEntry === undefined &&
      evictedKeys === null &&
      !indexHasDuplicateKeys;
    const nextIndex = buildNextIndexEntries(
      currentIndex,
      key,
      requiredBodyKey,
      evictedKeys,
      admittedEntries,
      skipFilter,
    );

    if (!indexHasDuplicateKeys) {
      const nextSorted =
        indexSorted !== null
          ? mergeSortedIndex(indexSorted, evictStop, key, requiredBodyKey, admittedEntries)
          : null;
      await commitIndex(nextIndex, {
        sorted: nextSorted,
        totalBytes: projectedBytes,
        hasDuplicateKeys: false,
        removedKeys: keysToRemove,
        addedEntries: admittedEntries,
      });
    } else {
      await commitIndex(nextIndex);
    }
  }

  async function readRecord(key: string): Promise<StoredProviderSnapshot | null> {
    const currentIndex = await ensureCacheIndex();
    const value = await storage.getItem(key);
    if (value === null) {
      // Storage shared with another window can lose a record this index still lists.
      if (currentIndex.some((entry) => entry.key === key)) await reconcileCache();
      return null;
    }
    try {
      const stored = parseStoredProviderSnapshot(key, value);
      if (!stored) throw new SyntaxError("Invalid provider snapshot");
      return stored;
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof RangeError)) throw error;
      bodies.delete(key);
      await storage.removeItem(key);
      await commitIndex(currentIndex.filter((entry) => entry.key !== key));
      return null;
    }
  }

  async function readBody(serverId: string, hash: string): Promise<CachedProviderSnapshot | null> {
    const key = bodyKey(serverId, hash);
    const resident = bodies.get(key);
    if (resident) return resident;
    const stored = await readRecord(key);
    if (!stored?.compactSnapshot) return null;
    try {
      const body = {
        ...stored,
        compactSnapshot: stored.compactSnapshot,
        entries: normalizeCatalogs(expandProviderSnapshot(stored.compactSnapshot)),
      };
      bodies.set(key, body);
      return body;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      await storage.removeItem(key);
      resetIndexState();
      return null;
    }
  }

  async function safely<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await runSerialized(operation);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      bodies.clear();
      return fallback;
    }
  }

  return {
    async materialize(serverId, snapshot) {
      const { snapshotHash: hash, compactSnapshot } = snapshot;
      if (!hash) return { ...snapshot, entries: normalizeCatalogs(snapshot.entries) };
      let body = await safely(async () => {
        const cached = await readBody(serverId, hash);
        if (cached) return cached;
        if (!compactSnapshot) throw new ProviderSnapshotCacheMissError();
        await writeRecord(bodyKey(serverId, hash), {
          version: CACHE_VERSION,
          hash,
          generatedAt: snapshot.generatedAt,
          compactSnapshot,
        });
        return await readBody(serverId, hash);
      }, null);
      if (!body) {
        if (!compactSnapshot) throw new ProviderSnapshotCacheMissError();
        body = {
          version: CACHE_VERSION,
          hash,
          generatedAt: snapshot.generatedAt,
          compactSnapshot,
          entries: normalizeCatalogs(expandProviderSnapshot(compactSnapshot)),
        };
      }
      return {
        ...snapshot,
        compactSnapshot: body.compactSnapshot,
        entries: snapshot.fetchedAt
          ? body.entries.map((entry) => ({
              ...entry,
              fetchedAt: snapshot.fetchedAt![entry.provider],
            }))
          : body.entries,
      };
    },
    readHash(serverId, hash) {
      return safely(() => readBody(serverId, hash), null);
    },
    knownHashes(serverId) {
      return safely(async () => {
        const held: string[] = [];
        // Hermes has no `toSorted`.
        const newestFirst = [...(await ensureCacheIndex())].sort((left, right) =>
          oldestFirst(right, left),
        );
        for (const entry of newestFirst) {
          const [server, kind, hash] = decodeCacheKey(entry.key);
          if (server === serverId && kind === "hash" && hash !== null) held.push(hash);
        }
        return held.slice(0, MAX_KNOWN_HASHES);
      }, []);
    },
    read(serverId, cwd) {
      return safely(async () => {
        const association = await readRecord(cacheKey(serverId, cwd));
        if (!association) return null;
        const body = await readBody(serverId, association.hash);
        if (!body) {
          // Storage may be removed or corrupted outside this owner's write queue.
          await reconcileCache();
          return null;
        }
        return {
          ...body,
          ...association,
          compactSnapshot: body.compactSnapshot,
          entries: association.fetchedAt
            ? body.entries.map((entry) => ({
                ...entry,
                fetchedAt: association.fetchedAt![entry.provider],
              }))
            : body.entries,
        };
      }, null);
    },
    write(input) {
      return safely(async () => {
        if (input.signal?.aborted) return;
        await writeRecord(
          cacheKey(input.serverId, input.cwd),
          {
            version: CACHE_VERSION,
            hash: input.hash,
            generatedAt: input.generatedAt,
            fetchedAt: input.fetchedAt,
          },
          {
            key: bodyKey(input.serverId, input.hash),
            input: {
              version: CACHE_VERSION,
              hash: input.hash,
              generatedAt: input.generatedAt,
              compactSnapshot: input.compactSnapshot,
            },
          },
        );
      }, undefined);
    },
  };
}

export const providerSnapshotCache = createProviderSnapshotCache(AsyncStorage);
