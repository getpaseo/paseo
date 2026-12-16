import {
  defineSyncCollection,
  type SyncCollectionDelta,
  type SyncCollectionSnapshot,
} from "@getpaseo/protocol/sync/descriptor";
import type { SyncReadResult } from "../handler.js";
import {
  createMemoryCollectionBackend,
  type MemoryCollectionBackend,
  type MemoryCollectionBackendOptions,
} from "../memory-collection.js";

// An agent-directory-shaped collection: every session reads the same partitions, but each one
// sees only the providers it may use.

export interface DirectoryAgent {
  id: string;
  title: string;
  provider: string;
  background?: boolean;
}

export interface DirectoryArgs {
  includeBackground?: boolean;
}

export const TestDirectory = defineSyncCollection<"test.directory", DirectoryArgs, DirectoryAgent>({
  prefix: "test.directory",
  key: ({ includeBackground }) => (includeBackground ? "all" : "foreground"),
  itemId: (agent) => agent.id,
  compare: (left, right) => left.title.localeCompare(right.title),
});

/** The directory's source of truth: plain agents plus change notifications. */
export function createDirectorySource(initial: DirectoryAgent[] = []) {
  const agents = new Map(initial.map((agent) => [agent.id, agent]));
  const listeners = new Set<() => void>();
  let reads = 0;
  const changed = () => {
    for (const listener of Array.from(listeners)) listener();
  };
  return {
    get reads() {
      return reads;
    },
    list(includeBackground: boolean): DirectoryAgent[] {
      reads += 1;
      return Array.from(agents.values()).filter((agent) => includeBackground || !agent.background);
    },
    set(agent: DirectoryAgent): void {
      agents.set(agent.id, agent);
      changed();
    },
    delete(id: string): void {
      agents.delete(id);
      changed();
    },
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type DirectorySource = ReturnType<typeof createDirectorySource>;

export type DirectoryBackend = MemoryCollectionBackend<DirectoryArgs, DirectoryAgent, null>;

export function createDirectoryBackend(
  source: DirectorySource,
  options: Omit<
    MemoryCollectionBackendOptions<DirectoryArgs, DirectoryAgent, null>,
    "resource" | "read" | "onChange"
  > = {},
): DirectoryBackend {
  return createMemoryCollectionBackend({
    ...options,
    resource: TestDirectory,
    read: async ({ includeBackground }) => ({
      items: source.list(includeBackground === true),
      meta: null,
    }),
    onChange: (notify) =>
      source.onChange(() => {
        notify({});
        notify({ includeBackground: true });
      }),
  });
}

type DirectoryResult = SyncReadResult<
  SyncCollectionSnapshot<DirectoryAgent, null>,
  SyncCollectionDelta<DirectoryAgent, null>
>;

/** Hides agents of providers a session may not use. Sequences pass through untouched. */
export function directoryProjection(providers: ReadonlySet<string>) {
  const visible = (agent: DirectoryAgent) => providers.has(agent.provider);
  const filterDelta = (delta: SyncCollectionDelta<DirectoryAgent, null>) => ({
    ...delta,
    upserts: delta.upserts.filter(({ value }) => visible(value)),
  });
  return {
    projectResponse: (result: DirectoryResult): DirectoryResult =>
      result.mode === "snapshot"
        ? {
            ...result,
            snapshot: {
              ...result.snapshot,
              items: result.snapshot.items.filter(({ value }) => visible(value)),
            },
          }
        : { ...result, delta: filterDelta(result.delta) },
    projectLive: (
      event: SyncCollectionDelta<DirectoryAgent, null>,
    ): SyncCollectionDelta<DirectoryAgent, null> | null => {
      const projected = filterDelta(event);
      return projected.upserts.length === 0 &&
        projected.removals.length === 0 &&
        projected.meta === undefined
        ? null
        : projected;
    },
  };
}
