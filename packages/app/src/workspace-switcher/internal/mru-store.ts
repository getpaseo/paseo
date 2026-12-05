import { z } from "zod";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

export const WORKSPACE_MRU_STORAGE_KEY = "paseo:workspace-mru";
const DEFAULT_MAX_MRU_ENTRIES = 40;

export interface WorkspaceMruStorage {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  clear(): Promise<void>;
}

const WorkspaceMruEntrySchema: z.ZodType<ActiveWorkspaceSelection> = z.strictObject({
  serverId: z.string().trim().min(1),
  workspaceId: z.string().trim().min(1),
});

const WorkspaceMruListSchema = z.array(WorkspaceMruEntrySchema);

function workspaceSelectionKey(selection: ActiveWorkspaceSelection): string {
  return `${selection.serverId}:${selection.workspaceId}`;
}

function normalizeEntry(input: unknown): ActiveWorkspaceSelection | null {
  const result = WorkspaceMruEntrySchema.safeParse(input);
  return result.success ? result.data : null;
}

function dedupeAndCap(
  entries: readonly ActiveWorkspaceSelection[],
  maxEntries: number,
): ActiveWorkspaceSelection[] {
  const seen = new Set<string>();
  const result: ActiveWorkspaceSelection[] = [];
  for (const entry of entries) {
    const key = workspaceSelectionKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
    if (result.length >= maxEntries) break;
  }
  return result;
}

function parseStoredOrder(
  stored: string | null,
  maxEntries: number,
): ActiveWorkspaceSelection[] | null {
  if (!stored) return null;
  try {
    const parsed = WorkspaceMruListSchema.safeParse(JSON.parse(stored));
    if (!parsed.success) return null;
    return dedupeAndCap(parsed.data, maxEntries);
  } catch {
    return null;
  }
}

export interface WorkspaceMruStore {
  getOrder(): readonly ActiveWorkspaceSelection[];
  recordVisit(selection: ActiveWorkspaceSelection): void;
  hydrate(): Promise<void>;
  isHydrated(): boolean;
  subscribe(listener: () => void): () => void;
}

export function createWorkspaceMruStore(
  storage: WorkspaceMruStorage,
  options?: { maxEntries?: number },
): WorkspaceMruStore {
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_MRU_ENTRIES);
  let order: ActiveWorkspaceSelection[] = [];
  let hydrated = false;
  let hydrationPromise: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) {
      listener();
    }
  }

  function persist(next: readonly ActiveWorkspaceSelection[]) {
    void storage.write(JSON.stringify(next)).catch(() => {});
  }

  function recordVisit(selection: ActiveWorkspaceSelection) {
    const normalized = normalizeEntry(selection);
    if (!normalized) return;
    const head = order[0];
    if (
      head &&
      head.serverId === normalized.serverId &&
      head.workspaceId === normalized.workspaceId
    ) {
      return;
    }
    order = dedupeAndCap([normalized, ...order], maxEntries);
    notify();
    persist(order);
  }

  function hydrate(): Promise<void> {
    if (hydrationPromise) return hydrationPromise;
    hydrationPromise = storage
      .read()
      .then((stored) => {
        const parsed = parseStoredOrder(stored, maxEntries);
        if (stored !== null && parsed === null) {
          if (order.length > 0) {
            persist(order);
          } else {
            void storage.clear().catch(() => {});
          }
          return undefined;
        }
        if (!parsed || parsed.length === 0) return;
        const hadPreHydrationVisits = order.length > 0;
        order = dedupeAndCap([...order, ...parsed], maxEntries);
        if (hadPreHydrationVisits) {
          persist(order);
        }
        return undefined;
      })
      .catch(() => {})
      .finally(() => {
        hydrated = true;
        notify();
      });
    return hydrationPromise;
  }

  return {
    getOrder: () => order,
    recordVisit,
    hydrate,
    isHydrated: () => hydrated,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
