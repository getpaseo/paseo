import { useCallback, useState } from "react";
import { useProjectVisibilityStore } from "@/stores/project-visibility-store";
import { createProjectPlacementKey } from "./workspace-structure";

export function useProjectVisibility(serverId: string, projectId: string) {
  const key = createProjectPlacementKey(serverId, projectId);
  const hidden = useProjectVisibilityStore((state) => state.hiddenProjectKeys?.has(key) ?? null);
  const isSaving = useProjectVisibilityStore((state) => state.savingProjectKeys.has(key));
  const [saveFailed, setSaveFailed] = useState(false);
  const setHidden = useCallback(
    (next: boolean) => {
      setSaveFailed(false);
      void useProjectVisibilityStore
        .getState()
        .setProjectHidden(key, next)
        .catch(() => {
          setSaveFailed(true);
        });
    },
    [key],
  );
  return { hidden, isSaving, saveFailed, setHidden };
}
