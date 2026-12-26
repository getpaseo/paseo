import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { useCallback, useMemo } from "react";
import { createWorkspaceFileAttachment } from "@/attachments/workspace-file";
import { resolveFocusedChatTarget } from "@/composer/focused-chat-target";
import { useDraftStore } from "@/stores/draft-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceRef } from "@/workspace/ref";

export function useAddFileToChat(workspace: WorkspaceRef) {
  const layout = useWorkspaceLayoutStore((state) => state.layoutByWorkspace[workspace.key]);
  const focusedChat = useMemo(
    () => resolveFocusedChatTarget({ serverId: workspace.serverId, layout }),
    [layout, workspace.serverId],
  );
  const addFile = useCallback(
    async (filePath: string) => {
      if (!focusedChat) {
        return;
      }
      await useDraftStore.getState().attachWorkspaceFile({
        draftKey: focusedChat.draftKey,
        attachment: createWorkspaceFileAttachment({ path: filePath }),
      });
      revealWorkspaceTab(workspace.key, focusedChat.tabId);
    },
    [focusedChat, workspace.key],
  );
  return { addFile, canAddToChat: focusedChat !== null };
}
