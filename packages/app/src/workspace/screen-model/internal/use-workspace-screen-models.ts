import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/contexts/toast-api-context";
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
  const toast = useToast();
  const { t } = useTranslation();
  const activeSelectionRef = useRef(activeSelection);
  activeSelectionRef.current = activeSelection;
  // Hooks hand out new objects on render; the long-lived hosts read the latest at call time.
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const translateRef = useRef(t);
  translateRef.current = t;
  const [models] = useState(() =>
    createWorkspaceScreenModels((workspace) =>
      createWorkspaceHostPort({
        workspace,
        notify: {
          copied: (label) => toastRef.current.copied(label),
          error: (message) => toastRef.current.error(message),
        },
        translate: (key) => translateRef.current(key),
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
