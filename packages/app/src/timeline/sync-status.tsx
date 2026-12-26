import type { AgentScreenReadySyncState } from "@/hooks/use-agent-screen-state-machine";
import { PanelProgressToast, type PanelProgress } from "@/components/panel-progress-toast";
import type { ToastState } from "@/components/toast-host";

export function TimelineSyncStatus({
  sync,
  toast,
  onDismiss,
}: {
  sync: AgentScreenReadySyncState | null;
  toast: ToastState | null;
  onDismiss: (id: number) => void;
}) {
  let progress: PanelProgress | null = null;
  if (sync?.status === "reconnecting") progress = "reconnecting";
  else if (sync?.status === "catching_up" && sync.ui === "status") progress = "updating";
  return (
    <PanelProgressToast panel="agent" progress={progress} toast={toast} onDismiss={onDismiss} />
  );
}
