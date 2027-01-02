import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { AgentStreamView } from "@/agent-stream/view";
import { useIsCompactFormFactor } from "@/constants/layout";
import { openWorkspaceExplorerDirectory } from "@/file-explorer/workspace-tree";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import {
  providerSubagentStreamId,
  useProviderSubagentTimelineState,
} from "@/panels/provider-subagent-panel";
import { RetainedChatContent } from "@/panels/retained-chat-content";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { getProviderSubagentDescriptor } from "@/subagents/provider-index";
import {
  providerSubagentKey,
  providerSubagentLifecycleStatus,
  useProviderSubagentStore,
} from "@/subagents/provider-store";
import type { TurnPresentation } from "@/timeline/turn-liveness";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import { parseWorkspaceRef } from "@/workspace/ref";

const EMPTY_PERMISSIONS = new Map<string, PendingPermission>();
const EMPTY_STREAM_ITEMS: StreamItem[] = [];

export interface ProviderSubagentEmbedProps {
  serverId: string;
  parentAgentId: string;
  subagentId: string;
  testID?: string;
}

/**
 * A provider subagent's read-only conversation outside the workspace: shares the subagent panel's
 * timeline observation, pagination, and stream rendering without its tab chrome.
 */
export function ProviderSubagentEmbed({
  serverId,
  parentAgentId,
  subagentId,
  testID,
}: ProviderSubagentEmbedProps) {
  const { t } = useTranslation();
  const key = providerSubagentKey(serverId, parentAgentId, subagentId);
  const streamId = providerSubagentStreamId(parentAgentId, subagentId);
  const { descriptor, timeline } = useProviderSubagentStore(
    useShallow((state) => ({
      descriptor: getProviderSubagentDescriptor(state.descriptors, key) ?? null,
      timeline: state.timelines.get(key) ?? null,
    })),
  );
  const parent = useSessionStore(
    (state) =>
      state.sessions[serverId]?.agents.get(parentAgentId) ??
      state.sessions[serverId]?.agentDetails.get(parentAgentId) ??
      null,
  );
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove after 2027-03-14.
  const supported = serverInfo?.features?.projectedSubagentTimeline === true;
  const workspace = parseWorkspaceRef({ serverId, workspaceId: parent?.workspaceId ?? null });
  const isCompact = useIsCompactFormFactor();
  const openOutsideDirectory = useOpenOutsideWorkspaceFolder(serverId);
  const openWorkspaceDirectory = useCallback(
    (directoryPath: string) => {
      if (!workspace) return;
      openWorkspaceExplorerDirectory({
        workspace,
        directoryPath,
        isCompact,
        onOutsideDirectory: openOutsideDirectory,
      });
    },
    [isCompact, openOutsideDirectory, workspace],
  );
  const historyPagination = useProviderSubagentTimelineState({
    client,
    isConnected,
    supported,
    serverId,
    parentAgentId,
    subagentId,
    timeline,
  });

  const streamContext = useMemo<AgentScreenAgent>(
    () => ({
      serverId,
      id: streamId,
      provider: descriptor?.provider ?? parent?.provider,
      status: descriptor ? providerSubagentLifecycleStatus(descriptor.status) : "initializing",
      cwd: descriptor?.cwd ?? parent?.cwd ?? "",
      workspaceId: parent?.workspaceId,
      projectPlacement: parent?.projectPlacement,
    }),
    [descriptor, parent, serverId, streamId],
  );
  const turnPresentation = useMemo<TurnPresentation>(
    () => ({
      isActive: descriptor?.status === "running",
      isCancelling: false,
      startedAt: null,
      turnId: null,
    }),
    [descriptor?.status],
  );

  if (serverInfo && !supported) {
    return (
      <View style={styles.unsupported} testID={testID ?? "provider-subagent-embed-unsupported"}>
        <Text style={styles.unsupportedText}>{t("message.actions.forkUnavailable")}</Text>
      </View>
    );
  }

  return (
    <View style={styles.root} testID={testID}>
      <RetainedChatContent>
        <AgentStreamView
          agentId={streamId}
          serverId={serverId}
          workspace={workspace ?? undefined}
          context={streamContext}
          streamItems={timeline?.tail ?? EMPTY_STREAM_ITEMS}
          streamHead={timeline?.head ?? EMPTY_STREAM_ITEMS}
          turnPresentation={turnPresentation}
          pendingPermissions={EMPTY_PERMISSIONS}
          isAuthoritativeHistoryReady
          onOpenWorkspaceDirectory={workspace ? openWorkspaceDirectory : undefined}
          readOnly
          historyPagination={historyPagination}
        />
      </RetainedChatContent>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, minHeight: 0 },
  unsupported: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  unsupportedText: { color: theme.colors.foregroundMuted, textAlign: "center" },
}));
