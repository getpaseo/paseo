import { useEffect, useRef, useState } from "react";
import { useRelinquishWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import type { WorkspaceRef } from "@/workspace/ref";
import { createWorkspaceScreenModels, type WorkspaceScreenModels } from "./models";
import { createWorkspaceHostPort } from "./production-host";

/**
 * Owns the deck's per-workspace screen models, wiring each model's `onUserAction` to relinquish
 * an opening workspace switch cover only while that workspace is the active selection.
 */
export function useWorkspaceScreenModels(
  activeSelection: WorkspaceRef | null,
): WorkspaceScreenModels {
  const relinquishWorkspaceSwitch = useRelinquishWorkspaceSwitch();
  const activeSelectionRef = useRef(activeSelection);
  activeSelectionRef.current = activeSelection;
  const [models] = useState(() =>
    createWorkspaceScreenModels((workspace) =>
      createWorkspaceHostPort({
        onUserAction: () => {
          if (activeSelectionRef.current === workspace) {
            relinquishWorkspaceSwitch(workspace);
          }
        },
      }),
    ),
  );
  useEffect(() => () => models.disposeAll(), [models]);
  return models;
}
