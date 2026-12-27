import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useToast } from "@/contexts/toast-api-context";
import { useRelinquishWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceCopyOutcome, WorkspaceTerminalNotice } from "./host";
import { createWorkspaceScreenModels, type WorkspaceScreenModels } from "./models";
import { showCopyOutcome } from "./copy-toasts";
import { showTerminalNotice } from "./terminal-toasts";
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
  const reportCopy = useStableEvent((outcome: WorkspaceCopyOutcome) =>
    showCopyOutcome(toast, t, outcome),
  );
  const reportTerminal = useStableEvent((notice: WorkspaceTerminalNotice) =>
    showTerminalNotice(toast, t, notice),
  );
  const reportScriptFailure = useStableEvent((message: string) =>
    toast.show(message, { variant: "error" }),
  );
  const [models] = useState(() =>
    createWorkspaceScreenModels((workspace) =>
      createWorkspaceHostPort({
        reportCopy,
        reportTerminal,
        reportScriptFailure,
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
