import { z } from "zod";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { isScreenLocation, switcherLocationKey, type SwitcherLocation } from "./location";

export const WORKSPACE_MRU_STORAGE_KEY = "paseo:workspace-mru";
const DEFAULT_MAX_MRU_ENTRIES = 40;

export interface WorkspaceMruStorage {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  clear(): Promise<void>;
}

const WorkspaceMruEntrySchema: z.ZodType<SwitcherLocation> = z.union([
  z.strictObject({
    serverId: z.string().trim().min(1),
    workspaceId: z.string().trim().min(1),
  }),
  z.strictObject({
    serverId: z.string().trim().min(1),
    pluginId: z.string().trim().min(1),
    screenId: z.string().trim().min(1),
    params: z.record(z.string(), z.string()),
  }),
]);

const WorkspaceMruListSchema = z.array(WorkspaceMruEntrySchema);

function normalizeEntry(input: unknown): SwitcherLocation | null {
  const result = WorkspaceMruEntrySchema.safeParse(input);
  return result.success ? result.data : null;
}

function dedupeAndCap(
  entries: readonly SwitcherLocation[],
  maxEntries: number,
): SwitcherLocation[] {
  const seen = new Set<string>();
  const result: SwitcherLocation[] = [];
  for (const entry of entries) {
    const key = switcherLocationKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
    if (result.length >= maxEntries) break;
  }
  return result;
}

function parseStoredOrder(stored: string | null, maxEntries: number): SwitcherLocation[] | null {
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
  getOrder(): readonly SwitcherLocation[];
  /** The workspace visits alone, a stable reference until the order changes. */
  getWorkspaceOrder(): readonly ActiveWorkspaceSelection[];
  recordVisit(selection: SwitcherLocation): void;
  hydrate(): Promise<void>;
  isHydrated(): boolean;
  subscribe(listener: () => void): () => void;
}

export function createWorkspaceMruStore(
  storage: WorkspaceMruStorage,
  options?: { maxEntries?: number },
): WorkspaceMruStore {
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_MRU_ENTRIES);
  let order: SwitcherLocation[] = [];
  let workspaceOrder: { source: readonly SwitcherLocation[]; value: ActiveWorkspaceSelection[] } = {
    source: order,
    value: [],
  };
  let hydrated = false;
  let hydrationPromise: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) {
      listener();
    }
  }

  function persist(next: readonly SwitcherLocation[]) {
    void storage.write(JSON.stringify(next)).catch(() => {});
  }

  function getWorkspaceOrder(): readonly ActiveWorkspaceSelection[] {
    if (workspaceOrder.source !== order) {
      const value: ActiveWorkspaceSelection[] = [];
      for (const entry of order) {
        if (!isScreenLocation(entry)) value.push(entry);
      }
      workspaceOrder = { source: order, value };
    }
    return workspaceOrder.value;
  }

  function recordVisit(selection: SwitcherLocation) {
    const normalized = normalizeEntry(selection);
    if (!normalized) return;
    const head = order[0];
    if (head && JSON.stringify(head) === JSON.stringify(normalized)) {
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
    getWorkspaceOrder,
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
