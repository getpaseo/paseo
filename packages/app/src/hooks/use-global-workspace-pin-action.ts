import { useActionHandler } from "@/actions";
import { useWorkspacePinToggle } from "@/hooks/use-workspace-pin-toggle";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";

// Keep the shortcut active for the routed workspace even when its sidebar row is hidden.
export function useGlobalWorkspacePinAction() {
  const selection = useActiveWorkspaceSelection();
  const { canPin, togglePin } = useWorkspacePinToggle(
    selection?.serverId ?? null,
    selection?.workspaceId ?? null,
  );
  useActionHandler(
    "paseo/workspace.pin",
    () => {
      if (!togglePin()) return { handled: false };
    },
    { enabled: canPin },
  );
}
