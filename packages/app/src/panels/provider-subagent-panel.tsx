import { getProviderSubagentDescriptor } from "@/subagents/provider-index";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { useShallow } from "zustand/react/shallow";
import { AgentStreamView } from "@/agent-stream/view";
import { useProviderIcon } from "@/components/provider-icons";
import {
  resolveComposerTrackControlClearance,
  resolveComposerTrackTailClearance,
} from "@/composer/pill-styles";
import { ComposerTrackBar } from "@/composer/tracks";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import { usePaneContext, usePaneTarget } from "@/panels/pane-context";
import { PaneSubtitle } from "@/panels/pane-subtitle";
import { definePanel, type PanelDescriptor } from "@/panels/panel-registry";
import { providerSubagentTabLabel } from "@/panels/tab-labels";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { SheetTab } from "@/stores/workspace-layout-store";
import { ParentAgentCallout } from "@/subagents/parent";
import { type SubagentRow, useSubagentsForParent } from "@/subagents/select";
import { useSubagentSheetTab } from "@/subagents/sheet-tab";
import { SubagentsTrack } from "@/subagents/track";
import {
  providerSubagentKey,
  providerSubagentLifecycleStatus,
  refreshProviderSubagents,
  observeProviderSubagentTimeline,
  loadOlderProviderSubagentTimeline,
  useProviderSubagentStore,
  type ProviderSubagentTimelineState,
} from "@/subagents/provider-store";
import { useTranslation } from "react-i18next";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import {
  deriveSubagentStatusBucket,
  useArchiveFinishedSubagents,
  useArchiveProviderSubagent,
} from "@/subagents";
import { TIMELINE_FETCH_PAGE_SIZE } from "@/timeline/timeline-fetch-policy";
import type { TurnPresentation } from "@/timeline/turn-liveness";
import { openWorkspaceExplorerDirectory } from "@/file-explorer/workspace-tree";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";

const EMPTY_PERMISSIONS = new Map<string, PendingPermission>();
const EMPTY_STREAM_ITEMS: StreamItem[] = [];
const NOOP_SUBAGENT = () => undefined;

function resolveChildTrackClearance(childCount: number, isCompact: boolean) {
  if (childCount === 0) return { tail: 0, controls: 0 };
  return {
    tail: resolveComposerTrackTailClearance(isCompact),
    controls: resolveComposerTrackControlClearance(isCompact),
  };
}

function ProviderSubagentChildTrack({
  serverId,
  workspaceId,
  parentAgentId,
  parentSubagentId,
  rows,
  onOpenProviderSubagent,
  sheetTabFor,
}: {
  serverId: string;
  workspaceId: string;
  parentAgentId: string;
  parentSubagentId: string;
  rows: ReturnType<typeof useSubagentsForParent>;
  onOpenProviderSubagent: (parentAgentId: string, subagentId: string) => void;
  sheetTabFor: (row: SubagentRow) => SheetTab | null;
}) {
  const archiveFinishedSubagents = useArchiveFinishedSubagents({
    serverId,
    parentAgentId,
    parentSubagentId,
    rows,
  });
  const archiveProviderSubagent = useArchiveProviderSubagent(serverId);
  if (rows.length === 0) return null;
  return (
    <ComposerTrackBar>
      <SubagentsTrack
        serverId={serverId}
        workspaceId={workspaceId}
        rows={rows}
        onOpenSubagent={NOOP_SUBAGENT}
        onOpenProviderSubagent={onOpenProviderSubagent}
        sheetTabFor={sheetTabFor}
        onArchiveSubagent={NOOP_SUBAGENT}
        onArchiveProviderSubagent={archiveProviderSubagent}
        onArchiveFinished={archiveFinishedSubagents.archiveFinished}
        archiveFinishedStatus={archiveFinishedSubagents.status}
      />
    </ComposerTrackBar>
  );
}

function formatProviderLabel(provider: string): string {
  return provider
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function useProviderSubagentDescriptor(
  target: { kind: "provider_subagent"; parentAgentId: string; subagentId: string },
  context: { serverId: string },
): PanelDescriptor {
  const descriptor = useProviderSubagentStore((state) =>
    getProviderSubagentDescriptor(
      state.descriptors,
      providerSubagentKey(context.serverId, target.parentAgentId, target.subagentId),
    ),
  );
  const parentProvider = useSessionStore(
    (state) => state.sessions[context.serverId]?.agents.get(target.parentAgentId)?.provider,
  );
  const provider = descriptor?.provider ?? parentProvider ?? "agent";
  const subagentType = descriptor?.title?.trim();
  const label = providerSubagentTabLabel(descriptor);
  const providerLabel = `${formatProviderLabel(provider)} subagent`;
  return {
    label,
    subtitle:
      subagentType && subagentType !== label ? `${subagentType} · ${providerLabel}` : providerLabel,
    tooltip: label,
    titleState: descriptor ? "ready" : "loading",
    icon: useProviderIcon(provider, context.serverId),
    statusBucket: descriptor
      ? deriveSubagentStatusBucket(providerSubagentLifecycleStatus(descriptor.status))
      : null,
  };
}

function useProviderSubagentTimelineState(input: {
  client: ReturnType<typeof useHostRuntimeClient>;
  isConnected: boolean;
  supported: boolean;
  serverId: string;
  parentAgentId: string;
  subagentId: string;
  timeline: ProviderSubagentTimelineState | null;
}) {
  const { client, isConnected, supported, serverId, parentAgentId, subagentId, timeline } = input;
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);

  useEffect(() => {
    if (!client || !isConnected || !supported) return;
    // The open child pane is the only observer that keeps the parent listed on reconnect.
    useProviderSubagentStore.getState().trackParent(serverId, parentAgentId);
    void refreshProviderSubagents(client, serverId, parentAgentId, { track: false }).catch(
      () => undefined,
    );
    return () => {
      useProviderSubagentStore.getState().untrackParent(serverId, parentAgentId);
    };
  }, [client, isConnected, serverId, supported, parentAgentId]);

  useEffect(() => {
    if (!client || !isConnected || !supported) return;
    return observeProviderSubagentTimeline({
      client,
      serverId,
      parentAgentId,
      subagentId,
      limit: TIMELINE_FETCH_PAGE_SIZE,
      reportError: (error) => {
        console.error("[ProviderSubagentTimeline] Failed to refresh child history", {
          error,
          serverId,
          parentAgentId,
          subagentId,
        });
      },
    });
  }, [client, isConnected, supported, serverId, parentAgentId, subagentId]);

  const loadOlder = useCallback(async (): Promise<boolean> => {
    if (!client || !supported || isLoadingOlder || !timeline?.hasOlder || !timeline.epoch) {
      return false;
    }
    setIsLoadingOlder(true);
    try {
      return await loadOlderProviderSubagentTimeline({
        client,
        serverId,
        parentAgentId,
        subagentId,
        limit: TIMELINE_FETCH_PAGE_SIZE,
      });
    } catch {
      return false;
    } finally {
      setIsLoadingOlder(false);
    }
  }, [client, isLoadingOlder, parentAgentId, serverId, subagentId, supported, timeline]);

  const firstTimelineSeq = timeline?.cursor?.startSeq ?? null;
  const progressKey =
    timeline?.epoch && firstTimelineSeq !== null ? `${timeline.epoch}:${firstTimelineSeq}` : null;

  return useMemo(
    () => ({
      hasOlder: timeline?.hasOlder === true,
      isLoadingOlder,
      progressKey,
      onLoadOlder: loadOlder,
    }),
    [isLoadingOlder, loadOlder, progressKey, timeline?.hasOlder],
  );
}

function ProviderSubagentPanel() {
  const { t } = useTranslation();
  const { workspace, tabId, commands } = usePaneContext();
  const { openFileInWorkspace, openTab } = commands;
  const target = usePaneTarget();
  const { serverId, workspaceId } = workspace;
  invariant(target.kind === "provider_subagent", "ProviderSubagentPanel requires provider target");
  const key = providerSubagentKey(serverId, target.parentAgentId, target.subagentId);
  const streamId = `provider:${encodeURIComponent(target.parentAgentId)}:${encodeURIComponent(target.subagentId)}`;
  const { descriptor, timeline } = useProviderSubagentStore(
    useShallow((state) => ({
      descriptor: getProviderSubagentDescriptor(state.descriptors, key) ?? null,
      timeline: state.timelines.get(key) ?? null,
    })),
  );
  const parent = useSessionStore(
    (state) =>
      state.sessions[serverId]?.agents.get(target.parentAgentId) ??
      state.sessions[serverId]?.agentDetails.get(target.parentAgentId) ??
      null,
  );
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  // COMPAT(projectedSubagentTimeline): added after v0.8.0, remove after 2027-03-14.
  const supported = serverInfo?.features?.projectedSubagentTimeline === true;
  const isCompact = useIsCompactFormFactor();
  const childRows = useSubagentsForParent({
    serverId,
    parentAgentId: target.parentAgentId,
    providerParentSubagentId: target.subagentId,
  });
  const childTrackClearance = resolveChildTrackClearance(childRows.length, isCompact);
  const sheetTabFor = useSubagentSheetTab(workspace.key, tabId);
  const openOutsideDirectory = useOpenOutsideWorkspaceFolder(workspace.serverId);
  const openWorkspaceDirectory = useCallback(
    (directoryPath: string) => {
      openWorkspaceExplorerDirectory({
        workspace,
        directoryPath,
        isCompact,
        onOutsideDirectory: openOutsideDirectory,
      });
    },
    [isCompact, openOutsideDirectory, workspace],
  );
  const openProviderChild = useCallback(
    (parentAgentId: string, subagentId: string) => {
      openTab({ kind: "provider_subagent", parentAgentId, subagentId });
    },
    [openTab],
  );
  const historyPagination = useProviderSubagentTimelineState({
    client,
    isConnected,
    supported,
    serverId,
    parentAgentId: target.parentAgentId,
    subagentId: target.subagentId,
    timeline,
  });
  const subtitle = descriptor?.subtitle?.trim();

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
      <View style={styles.unsupported} testID="provider-subagent-panel-unsupported">
        <Text style={styles.unsupportedText}>{t("message.actions.forkUnavailable")}</Text>
      </View>
    );
  }

  return (
    <View style={styles.container} testID="provider-subagent-panel">
      {subtitle ? <PaneSubtitle text={subtitle} testID="provider-subagent-pane-subtitle" /> : null}
      <View style={styles.stream}>
        <AgentStreamView
          agentId={streamId}
          serverId={serverId}
          workspace={workspace}
          context={streamContext}
          streamItems={timeline?.tail ?? EMPTY_STREAM_ITEMS}
          streamHead={timeline?.head ?? EMPTY_STREAM_ITEMS}
          turnPresentation={turnPresentation}
          pendingPermissions={EMPTY_PERMISSIONS}
          isAuthoritativeHistoryReady
          onOpenWorkspaceFile={openFileInWorkspace}
          onOpenWorkspaceDirectory={openWorkspaceDirectory}
          readOnly
          historyPagination={historyPagination}
          bottomOverlayTailClearance={childTrackClearance.tail}
          bottomOverlayControlClearance={childTrackClearance.controls}
        />
        <ProviderSubagentChildTrack
          serverId={serverId}
          workspaceId={workspaceId}
          parentAgentId={target.parentAgentId}
          parentSubagentId={target.subagentId}
          rows={childRows}
          onOpenProviderSubagent={openProviderChild}
          sheetTabFor={sheetTabFor}
        />
      </View>
      <ParentAgentCallout serverId={serverId} parentAgentId={target.parentAgentId} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, minHeight: 0 },
  stream: { flex: 1, minHeight: 0 },
  unsupported: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  unsupportedText: { color: theme.colors.foregroundMuted, textAlign: "center" },
}));

export const providerSubagentPanelRegistration = definePanel("provider_subagent", {
  component: ProviderSubagentPanel,
  useDescriptor: useProviderSubagentDescriptor,
});
