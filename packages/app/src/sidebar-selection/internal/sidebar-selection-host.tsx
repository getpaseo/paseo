import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  useSidebarAppToast,
  useSidebarPersistentToast,
} from "@/components/sidebar/sidebar-toast-region";
import type { ToastState } from "@/components/toast-host";
import { useToast } from "@/contexts/toast-context";
import { useActionHandler, useActionScope } from "@/actions";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useOverlayRegistration } from "@/keyboard";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { archiveSelectedWorkspaces, createDefaultBulkArchiveDeps } from "./archive-selected";
import {
  useIsSidebarSelectionMode,
  useSidebarSelectionArchiving,
  useSidebarSelectionCount,
  useSidebarSelectionStore,
} from "./selection-store";
import { WorkspaceSelectionToast } from "./workspace-selection-toast";

const SELECTION_TOAST_ID = -1;
const ESCAPE_OVERLAY_KEYS = ["Escape"] as const;

/**
 * Coordinates sidebar workspace select mode: reconciles removed workspaces, binds Escape and
 * the archive shortcut, and keeps the persistent selection bar up in `SidebarToastRegion`.
 */
export function SidebarSelectionHost({
  active,
  workspaceEntriesByKey,
}: {
  active: boolean;
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
}): null {
  const toast = useToast();
  const appToast = useSidebarAppToast();
  const activeWorkspaceSelection = useActiveWorkspaceSelection();
  const selectionMode = useIsSidebarSelectionMode();
  const selectedCount = useSidebarSelectionCount();
  const isArchiving = useSidebarSelectionArchiving();

  const entriesRef = useRef(workspaceEntriesByKey);
  entriesRef.current = workspaceEntriesByKey;
  const activeSelectionRef = useRef(activeWorkspaceSelection);
  activeSelectionRef.current = activeWorkspaceSelection;
  const archiveAttemptRef = useRef(0);

  useEffect(() => {
    if (!selectionMode) return;
    const state = useSidebarSelectionStore.getState();
    if (
      !state.active ||
      (state.selectedKeys.size === 0 && state.rangeBaseKeys === null && state.anchorKey === null)
    ) {
      return;
    }
    state.reconcile(workspaceEntriesByKey);
  }, [selectionMode, workspaceEntriesByKey]);

  useEffect(() => {
    if (active) return;
    const state = useSidebarSelectionStore.getState();
    if (state.active && !state.isArchiving) {
      state.exit();
    }
  }, [active]);

  const handleExit = useCallback(() => {
    const state = useSidebarSelectionStore.getState();
    if (state.isArchiving) return;
    state.exit();
  }, []);

  const handleArchiveSelected = useCallback(() => {
    const store = useSidebarSelectionStore.getState();
    if (!store.active || store.isArchiving || store.selectedKeys.size === 0) return;

    const entries: SidebarWorkspaceEntry[] = [];
    for (const key of store.selectedKeys) {
      const entry = entriesRef.current.get(key);
      if (entry && entry.archivingAt === null) {
        entries.push(entry);
      }
    }
    if (entries.length === 0) {
      store.exit();
      return;
    }

    const attemptId = archiveAttemptRef.current + 1;
    archiveAttemptRef.current = attemptId;
    store.setArchiving(true);
    void archiveSelectedWorkspaces({
      workspaces: entries,
      toast,
      fallbackErrorToast: appToast,
      onArchiveStarted: () => {
        useSidebarSelectionStore.getState().exit();
      },
      deps: createDefaultBulkArchiveDeps(() => activeSelectionRef.current),
    }).finally(() => {
      if (archiveAttemptRef.current !== attemptId) return;
      const current = useSidebarSelectionStore.getState();
      if (current.isArchiving) {
        current.setArchiving(false);
      }
    });
  }, [appToast, toast]);

  useOverlayRegistration({
    keys: ESCAPE_OVERLAY_KEYS,
    // Keep Escape owned while select mode is active (including during worktree checks) so it
    // never falls through to interrupt a running agent in the open workspace; any higher-layer
    // confirmation dialog still receives Escape first.
    active: selectionMode && active,
    layer: 0,
    manageFocus: false,
    onKeyDown: (event) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      handleExit();
      return true;
    },
  });

  // Select mode is its own scope, so it keeps the archive action for its whole lifetime: pressing
  // it at 0 selected or during a worktree check never falls through to archive the open workspace.
  const actionScope = useActionScope("paseo/sidebar-selection", {
    active: selectionMode && active,
  });
  useActionHandler("paseo/workspace.archive", handleArchiveSelected, { scope: actionScope });

  const persistentToast = useMemo<ToastState | null>(() => {
    if (!selectionMode || !active) return null;
    return {
      id: SELECTION_TOAST_ID,
      content: (
        <WorkspaceSelectionToast
          selectedCount={selectedCount}
          isArchiving={isArchiving}
          onArchive={handleArchiveSelected}
          onExit={handleExit}
        />
      ),
      nativeMessage: null,
      variant: "default",
      layout: "action",
      durationMs: null,
      testID: "workspace-selection-toast",
    };
  }, [active, handleArchiveSelected, handleExit, isArchiving, selectedCount, selectionMode]);

  useSidebarPersistentToast(persistentToast);

  return null;
}
