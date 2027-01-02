import { startupAsyncStorage } from "@/runtime/startup-storage";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { flushDraftPersistStorage, useDraftStore } from "@/stores/draft-store";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { parseWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

export const ORPHANED_WORKSPACE_DRAFTS_SWEPT_STORAGE_KEY = "paseo:orphaned-workspace-drafts-swept";
const SWEEP_KEY = ORPHANED_WORKSPACE_DRAFTS_SWEPT_STORAGE_KEY;

function whenHydrated(store: {
  hasHydrated: () => boolean;
  onFinishHydration: (listener: () => void) => () => void;
}): Promise<void> {
  if (store.hasHydrated()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = store.onFinishHydration(() => {
      unsubscribe();
      resolve();
    });
  });
}

/** Removes drafts left behind by versions that closed New Agent tabs without discarding them. */
export async function sweepOrphanedWorkspaceDrafts(): Promise<void> {
  try {
    if (await startupAsyncStorage.getItem(SWEEP_KEY)) return;
    await Promise.all([
      whenHydrated(useWorkspaceLayoutStore.persist),
      whenHydrated(useDraftStore.persist),
    ]);

    const openDraftKeys = new Set<string>();
    for (const [workspaceKey, layout] of Object.entries(
      useWorkspaceLayoutStore.getState().layoutByWorkspace,
    )) {
      const identity = parseWorkspaceTabPersistenceKey(workspaceKey);
      if (!identity) continue;
      for (const { target } of collectAllTabs(layout.root)) {
        if (target.kind === "draft") {
          openDraftKeys.add(
            buildDraftStoreKey({ ...identity, agentId: "", draftId: target.draftId }),
          );
        }
      }
    }

    const removed = useDraftStore.getState().discardOrphanedWorkspaceDrafts(openDraftKeys);
    if (removed) {
      // Only record completion on a launch that reads the cleaned state back from disk.
      await flushDraftPersistStorage();
    } else {
      await startupAsyncStorage.setItem(SWEEP_KEY, "1");
    }
  } catch (error) {
    console.warn("[DraftStore] Failed to remove orphaned New Agent drafts", error);
  }
}
