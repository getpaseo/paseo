import { useCallback, useMemo } from "react";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";
import { i18n } from "@/i18n/i18next";
import { useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { markWorkspaceUnread } from "@/workspace/mark-unread";

export interface WorkspaceReadStateController {
  hasClearableAttention: boolean;
  canMarkUnread: boolean;
  clearAttention: () => Promise<void>;
  markUnread: () => Promise<void>;
}

export function resolveWorkspaceReadStateFlags({
  statusBucket,
  supportsMarkUnread,
  hasReadAgent,
}: {
  statusBucket: SidebarStateBucket;
  supportsMarkUnread: boolean;
  hasReadAgent?: boolean;
}): {
  hasClearableAttention: boolean;
  canMarkUnread: boolean;
} {
  return {
    hasClearableAttention: statusBucket === "attention" || statusBucket === "failed",
    // COMPAT(hasReadAgent): added after v0.22.2, remove after 2027-06-21 once all supported daemons report unread eligibility.
    canMarkUnread: supportsMarkUnread && statusBucket === "done" && hasReadAgent !== false,
  };
}

export function useWorkspaceReadState({
  serverId,
  workspaceId,
  statusBucket,
  hasReadAgent,
}: {
  serverId: string;
  workspaceId: string;
  statusBucket: SidebarStateBucket;
  hasReadAgent?: boolean;
}): WorkspaceReadStateController {
  const supportsMarkUnread = useHostFeature(serverId, "workspaceMarkUnread");
  const { hasClearableAttention, canMarkUnread } = resolveWorkspaceReadStateFlags({
    statusBucket,
    supportsMarkUnread,
    hasReadAgent,
  });

  const clearAttention = useCallback(async () => {
    if (!hasClearableAttention) {
      return;
    }
    const client = getHostRuntimeStore().getClient(serverId);
    if (!client) {
      throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
    }
    await client.clearWorkspaceAttention(workspaceId);
  }, [hasClearableAttention, serverId, workspaceId]);

  const markUnread = useCallback(async () => {
    if (!canMarkUnread) {
      return;
    }
    await markWorkspaceUnread(serverId, workspaceId);
  }, [canMarkUnread, serverId, workspaceId]);

  return useMemo(
    () => ({ hasClearableAttention, canMarkUnread, clearAttention, markUnread }),
    [canMarkUnread, clearAttention, hasClearableAttention, markUnread],
  );
}
