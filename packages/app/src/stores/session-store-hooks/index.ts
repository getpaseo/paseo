import type { WorkspaceSort } from "@/projects/workspace-structure";
import { useMemo } from "react";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useLocalProjectLinksStore } from "@/projects/local-project-links-store";
import {
  composeWorkspaceStructure,
  createWorkspaceStructureSelector,
  selectHasHydratedWorkspaces,
  selectHydratedWorkspaceServerIds,
  selectSettledCachedDirectoryServerIds,
  selectWorkspaceDirectoryServerIds,
  selectHasWorkspaces,
  selectProjectOrder,
  selectProjectRootPaths,
  selectRecommendedProjectPaths,
  selectWorkspace,
  selectWorkspaceDirectory,
  selectWorkspaceExists,
  selectWorkspaceFields,
  selectWorkspaceKeys,
  workspaceEqualityFns,
  type WorkspaceStructure,
} from "./selectors";
import { useSessionStore, type WorkspaceDescriptor } from "../session-store";

// These are the ONLY supported ways to read workspaces from the session store.
// Do not write raw `useSessionStore` selectors that return the workspaces Map, a session object,
// or the sessions dict — it breaks re-render isolation.

export type { WorkspaceStructure, WorkspaceStructureProject } from "./selectors";

export function useWorkspace(
  serverId: string | null,
  workspaceId: string | null,
): WorkspaceDescriptor | null {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectWorkspace(state, serverId, workspaceId),
    workspaceEqualityFns.identity,
  );
}

export function useWorkspaceFields<T>(
  serverId: string | null,
  workspaceId: string | null,
  project: (w: WorkspaceDescriptor) => T,
): T | null {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectWorkspaceFields(state, serverId, workspaceId, project),
    workspaceEqualityFns.deep,
  );
}

export function useWorkspaceExists(serverId: string | null, workspaceId: string | null): boolean {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectWorkspaceExists(state, serverId, workspaceId),
    workspaceEqualityFns.identity,
  );
}

export function useHasHydratedWorkspaces(serverId: string | null): boolean {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectHasHydratedWorkspaces(state, serverId),
    workspaceEqualityFns.identity,
  );
}

export function useHydratedWorkspaceServerIds(serverIds: string[]): string[] {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectHydratedWorkspaceServerIds(state, serverIds),
    workspaceEqualityFns.deep,
  );
}

export function useWorkspaceDirectoryServerIds(serverIds: string[]): string[] {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectWorkspaceDirectoryServerIds(state, serverIds),
    workspaceEqualityFns.deep,
  );
}

export function useSettledCachedDirectoryServerIds(serverIds: string[]): string[] {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectSettledCachedDirectoryServerIds(state, serverIds),
    workspaceEqualityFns.deep,
  );
}

export function useWorkspaceDirectory(
  serverId: string | null,
  workspaceId: string | null,
): string | null {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectWorkspaceDirectory(state, serverId, workspaceId),
    workspaceEqualityFns.identity,
  );
}

export function useWorkspaceStructure(
  serverIds: string[],
  workspaceSort?: WorkspaceSort,
): WorkspaceStructure {
  const localProjectLinks = useLocalProjectLinksStore((state) => state.links);
  const selectStructure = useMemo(
    () => createWorkspaceStructureSelector(serverIds, workspaceSort, localProjectLinks),
    [localProjectLinks, serverIds, workspaceSort],
  );
  const structure = useStoreWithEqualityFn(
    useSessionStore,
    selectStructure,
    workspaceEqualityFns.deep,
  );
  const projectOrder = useStoreWithEqualityFn(
    useSidebarOrderStore,
    (state) => selectProjectOrder(state),
    workspaceEqualityFns.deep,
  );
  const workspaceOrderByProject = useSidebarOrderStore((state) =>
    workspaceSort === "manual" ? state.workspaceOrderByProject : undefined,
  );
  return useMemo(
    () =>
      composeWorkspaceStructure({
        structure,
        projectOrder,
        workspaceOrderByProject,
      }),
    [projectOrder, structure, workspaceOrderByProject],
  );
}

export function useWorkspaceKeys(serverId: string | null): string[] {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectWorkspaceKeys(state, serverId),
    workspaceEqualityFns.deep,
  );
}

export function useRecommendedProjectPaths(serverId: string | null): string[] {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectRecommendedProjectPaths(state, serverId),
    workspaceEqualityFns.deep,
  );
}

export function useProjectRootPaths(serverId: string | null): string[] {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectProjectRootPaths(state, serverId),
    workspaceEqualityFns.deep,
  );
}

export function useHasWorkspaces(serverId: string | null): boolean {
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectHasWorkspaces(state, serverId),
    workspaceEqualityFns.identity,
  );
}
