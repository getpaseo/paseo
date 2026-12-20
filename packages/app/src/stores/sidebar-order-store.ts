import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

interface SidebarOrderStoreState {
  projectOrder: string[];
  pinnedWorkspaceOrder: string[];
  workspaceOrderByProject: Record<string, string[]>;
  getProjectOrder: () => string[];
  setProjectOrder: (keys: string[]) => void;
  getPinnedWorkspaceOrder: () => string[];
  setPinnedWorkspaceOrder: (keys: string[]) => void;
  getWorkspaceOrder: (projectViewKey: string) => string[];
  setWorkspaceOrder: (projectViewKey: string, keys: string[]) => void;
}

interface SidebarOrderPersistedState {
  projectOrder?: string[];
  pinnedWorkspaceOrder?: string[];
  workspaceOrderByProject?: Record<string, string[]>;
  projectOrderByServerId?: Record<string, string[]>;
  workspaceOrderByServerAndProject?: Record<string, string[]>;
}

const StringArrayRecordSchema = z.record(z.string(), z.array(z.string()));
const SidebarOrderPersistedStateSchema = z.strictObject({
  projectOrder: z.array(z.string()).optional(),
  pinnedWorkspaceOrder: z.array(z.string()).optional(),
  workspaceOrderByProject: StringArrayRecordSchema.optional(),
  projectOrderByServerId: StringArrayRecordSchema.optional(),
  workspaceOrderByServerAndProject: StringArrayRecordSchema.optional(),
});

interface SidebarWorkspaceOrderScope {
  serverId: string;
  projectViewKey: string;
}

// Trims each key. Only for persisted state read at migration time, where a
// stray space is an artifact of an older format rather than part of the key.
function normalizeKeys(keys: string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const rawKey of keys) {
    const key = rawKey.trim();
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    normalized.push(key);
  }

  return normalized;
}

function isBlankKey(key: string): boolean {
  if (key.length === 0) return true;
  const first = key.charCodeAt(0);
  if (first > 32 && first < 127) return false;
  return key.trim().length === 0;
}

/**
 * Drops blank keys and duplicates but keeps each key exactly as given. View
 * keys embed a project's path, so a directory whose name ends in a space
 * produces a key that ends in a space. Trimming it stores a key that can never
 * match the one the sidebar looks up, so the caller sees its key as missing,
 * writes it again, and the effect that reconciles the order never settles.
 */
function dedupeKeys(keys: string[]): string[] {
  if (keys.length === 0) return [];
  const seen = new Set<string>();
  const deduped: string[] = [];

  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    if (isBlankKey(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(key);
  }

  return deduped;
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index++) {
    if (typeof value[index] !== "string") return false;
  }
  return true;
}

function isStringArrayRecord(value: unknown): value is Record<string, string[]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  for (const key in value) {
    if (!Object.hasOwn(value, key) || key === "__proto__") continue;
    if (!isStringArray((value as Record<string, unknown>)[key])) return false;
  }
  return true;
}

const SIDEBAR_ORDER_PERSISTED_KEYS = new Set([
  "projectOrder",
  "pinnedWorkspaceOrder",
  "workspaceOrderByProject",
  "projectOrderByServerId",
  "workspaceOrderByServerAndProject",
  "__proto__",
]);

function validateSidebarOrderPersistedState(value: unknown): SidebarOrderPersistedState | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!SIDEBAR_ORDER_PERSISTED_KEYS.has(key)) {
      return null;
    }
  }

  const projectOrder = record.projectOrder;
  if (projectOrder !== undefined && !isStringArray(projectOrder)) return null;

  const pinnedWorkspaceOrder = record.pinnedWorkspaceOrder;
  if (pinnedWorkspaceOrder !== undefined && !isStringArray(pinnedWorkspaceOrder)) return null;

  const workspaceOrderByProject = record.workspaceOrderByProject;
  if (workspaceOrderByProject !== undefined && !isStringArrayRecord(workspaceOrderByProject)) {
    return null;
  }

  const projectOrderByServerId = record.projectOrderByServerId;
  if (projectOrderByServerId !== undefined && !isStringArrayRecord(projectOrderByServerId)) {
    return null;
  }

  const workspaceOrderByServerAndProject = record.workspaceOrderByServerAndProject;
  if (
    workspaceOrderByServerAndProject !== undefined &&
    !isStringArrayRecord(workspaceOrderByServerAndProject)
  ) {
    return null;
  }

  return record as SidebarOrderPersistedState;
}

function normalizeWorkspaceOrderByProject(
  workspaceOrderByProject: Record<string, string[]> | undefined,
): Record<string, string[]> {
  const normalized: Record<string, string[]> = {};
  if (!workspaceOrderByProject) return normalized;
  for (const projectViewKey in workspaceOrderByProject) {
    if (!Object.hasOwn(workspaceOrderByProject, projectViewKey) || projectViewKey === "__proto__") {
      continue;
    }
    if (isBlankKey(projectViewKey)) continue;
    normalized[projectViewKey] = dedupeKeys(workspaceOrderByProject[projectViewKey]);
  }
  return normalized;
}

function extractWorkspaceOrderScope(scopeKey: string): SidebarWorkspaceOrderScope | null {
  const separatorIndex = scopeKey.indexOf("::");
  if (separatorIndex < 0) return null;
  const serverId = scopeKey.slice(0, separatorIndex).trim();
  const projectViewKey = scopeKey.slice(separatorIndex + 2).trim();
  if (!serverId || !projectViewKey) return null;
  return { serverId, projectViewKey };
}

function normalizeLegacyWorkspaceKey(serverId: string, rawWorkspaceKey: string): string | null {
  const workspaceKey = rawWorkspaceKey.trim();
  if (!workspaceKey) return null;
  const serverPrefix = `${serverId}:`;
  return workspaceKey.startsWith(serverPrefix) ? workspaceKey : `${serverPrefix}${workspaceKey}`;
}

export function migrateSidebarOrderState(persistedState: unknown): {
  projectOrder: string[];
  pinnedWorkspaceOrder: string[];
  workspaceOrderByProject: Record<string, string[]>;
} {
  const state = validateSidebarOrderPersistedState(persistedState);
  if (!state) {
    return { projectOrder: [], pinnedWorkspaceOrder: [], workspaceOrderByProject: {} };
  }

  const projectOrder = dedupeKeys(state.projectOrder ?? []);
  const projectOrderByServerId = state.projectOrderByServerId;
  if (projectOrderByServerId) {
    const seenProjects = new Set(projectOrder);
    for (const serverId in projectOrderByServerId) {
      if (!Object.hasOwn(projectOrderByServerId, serverId) || serverId === "__proto__") continue;
      for (const key of normalizeKeys(projectOrderByServerId[serverId])) {
        if (seenProjects.has(key)) continue;
        seenProjects.add(key);
        projectOrder.push(key);
      }
    }
  }

  const workspaceOrderByProject = normalizeWorkspaceOrderByProject(state.workspaceOrderByProject);
  const workspaceOrderByServerAndProject = state.workspaceOrderByServerAndProject;
  if (workspaceOrderByServerAndProject) {
    for (const scopeKey in workspaceOrderByServerAndProject) {
      if (!Object.hasOwn(workspaceOrderByServerAndProject, scopeKey) || scopeKey === "__proto__") {
        continue;
      }
      const scope = extractWorkspaceOrderScope(scopeKey);
      if (!scope) continue;
      const existing = workspaceOrderByProject[scope.projectViewKey] ?? [];
      const merged = [...existing];
      const seen = new Set(merged);
      for (const key of workspaceOrderByServerAndProject[scopeKey]) {
        const workspaceKey = normalizeLegacyWorkspaceKey(scope.serverId, key);
        if (!workspaceKey || seen.has(workspaceKey)) continue;
        seen.add(workspaceKey);
        merged.push(workspaceKey);
      }
      workspaceOrderByProject[scope.projectViewKey] = merged;
    }
  }

  return {
    projectOrder,
    pinnedWorkspaceOrder: dedupeKeys(state.pinnedWorkspaceOrder ?? []),
    workspaceOrderByProject,
  };
}

export const useSidebarOrderStore = create<SidebarOrderStoreState>()(
  persist(
    (set, get) => ({
      projectOrder: [],
      pinnedWorkspaceOrder: [],
      workspaceOrderByProject: {},
      getProjectOrder: () => get().projectOrder,
      setProjectOrder: (keys) => {
        set({ projectOrder: dedupeKeys(keys) });
      },
      getPinnedWorkspaceOrder: () => get().pinnedWorkspaceOrder,
      setPinnedWorkspaceOrder: (keys) => {
        set({ pinnedWorkspaceOrder: dedupeKeys(keys) });
      },
      getWorkspaceOrder: (projectViewKey) => {
        if (!projectViewKey.trim()) return [];
        return get().workspaceOrderByProject[projectViewKey] ?? [];
      },
      setWorkspaceOrder: (projectViewKey, keys) => {
        if (!projectViewKey.trim()) return;
        set((state) => ({
          workspaceOrderByProject: {
            ...state.workspaceOrderByProject,
            [projectViewKey]: dedupeKeys(keys),
          },
        }));
      },
    }),
    {
      name: "sidebar-project-workspace-order",
      storage: createValidatedPersistStorage(AsyncStorage, SidebarOrderPersistedStateSchema),
      partialize: (state) => ({
        projectOrder: state.projectOrder,
        pinnedWorkspaceOrder: state.pinnedWorkspaceOrder,
        workspaceOrderByProject: state.workspaceOrderByProject,
      }),
      version: 3,
      migrate: migrateSidebarOrderState,
    },
  ),
);
