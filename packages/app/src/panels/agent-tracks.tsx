import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { isAgentBusy, isAgentTurnRunning } from "@getpaseo/protocol/agent-state-bucket";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import type { View } from "react-native";
import { BackgroundWorkTrack, createHostBackgroundWorkModel } from "@/background-work";
import { WorkspaceDiffStatPill } from "@/composer/diff-stat-pill";
import { AgentTaskList } from "@/composer/task-list";
import { ComposerTrackBar } from "@/composer/tracks";
import { useWorkspaceHasDiffStat } from "@/composer/workspace-diff-stat";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSettings } from "@/hooks/use-settings";
import { useRunAfterWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import { usePaneContext } from "@/panels/pane-context";
import { PluginComposerPillItems, PluginComposerPills } from "@/plugins";
import { buttonMatches } from "@/plugins/buttons/model";
import { pluginButtonStore } from "@/plugins/buttons/store";
import { pluginRegistry } from "@/plugins/registry";
import { useHostFeatureAvailability } from "@/runtime/host-features";
import { useHostRuntimeStore } from "@/runtime/host-runtime";
import { AgentHeartbeatsTrack } from "@/schedules/agent-heartbeats-track";
import { liveHeartbeatsStoreOf } from "@/schedules/live-heartbeats";
import { selectSubagentBucket } from "@/stores/session-agent-index";
import { selectAgentTurnPresentation, useSessionStore } from "@/stores/session-store";
import {
  useArchiveFinishedSubagents,
  useArchiveProviderSubagent,
  useArchiveSubagent,
  useDetachSubagent,
  useSubagentSheetTab,
  useSubagentsForParent,
} from "@/subagents";
import { ParentAgentPill } from "@/subagents/parent";
import { parentPrefix } from "@/subagents/provider-index";
import { refreshProviderSubagents, useProviderSubagentStore } from "@/subagents/provider-store";
import { SubagentsTrack } from "@/subagents/track";
import { isInOtherWorkspace } from "@/subagents/workspace-meta";
import type { TodoEntry } from "@/types/stream";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openPreferredWorkspaceTarget } from "@/workspace-tabs/open-beside";
import { openComposerChanges } from "@/workspace-tabs/open-supporting-view";

const NO_SUBSCRIPTION = () => () => {};
const ignoreRefreshError = () => undefined;

function hasAnyPaseoSubagent(
  state: ReturnType<typeof useSessionStore.getState>,
  serverId: string,
  parentAgentId: string,
): boolean {
  const parent = { serverId, agentId: parentAgentId };
  for (const session of Object.values(state.sessions)) {
    const bucket = selectSubagentBucket(session.agentIndex, parent);
    if (!bucket) continue;
    for (const agent of bucket.values()) {
      if (!agent.archivedAt && !agent.background) {
        return true;
      }
    }
  }
  return false;
}

function hasAgentHeartbeat(
  items: readonly ScheduleSummary[] | undefined,
  agentId: string,
): boolean {
  if (!items) return false;
  for (const schedule of items) {
    if (
      schedule.target.type === "agent" &&
      schedule.target.agentId === agentId &&
      schedule.status !== "completed"
    ) {
      return true;
    }
  }
  return false;
}

function useHasAgentHeartbeats(serverId: string, agentId: string): boolean {
  const runtime = useHostRuntimeStore();
  // COMPAT(liveHeartbeats): added in v0.23.0, remove fallback after 2027-06-26.
  const useLegacyFallback = useHostFeatureAvailability(serverId, "liveHeartbeats") === false;
  const store = useMemo(
    () => (useLegacyFallback ? null : liveHeartbeatsStoreOf(serverId, runtime)),
    [runtime, serverId, useLegacyFallback],
  );
  const getSnapshot = useCallback(
    () =>
      useLegacyFallback ? true : hasAgentHeartbeat(store?.getSnapshot()?.data?.items, agentId),
    [agentId, store, useLegacyFallback],
  );
  return useSyncExternalStore(store?.subscribe ?? NO_SUBSCRIPTION, getSnapshot, getSnapshot);
}

function useHasPluginComposerPills(
  serverId: string,
  workspaceId: string,
  agentId: string,
): boolean {
  const getItemSnapshot = useCallback(() => {
    for (const plugin of pluginRegistry.getSnapshot()) {
      if (plugin.serverId === serverId && plugin.composerPillItems.length > 0) {
        return true;
      }
    }
    return false;
  }, [serverId]);
  const hasItems = useSyncExternalStore(pluginRegistry.subscribe, getItemSnapshot, getItemSnapshot);

  const getButtonSnapshot = useCallback(() => {
    for (const entry of pluginButtonStore.getSnapshot()) {
      if (buttonMatches(entry, serverId, workspaceId, agentId)) {
        return true;
      }
    }
    return false;
  }, [agentId, serverId, workspaceId]);
  const hasButtons = useSyncExternalStore(
    pluginButtonStore.subscribe,
    getButtonSnapshot,
    getButtonSnapshot,
  );

  return hasItems || hasButtons;
}

/**
 * The pane's ambient context — workspace changes, subagents, and tasks — as a row of pills above
 * the composer.
 *
 * The row shares the composer's keyboard transform and owns the space between itself and the
 * transcript. Each pill owns its action while tab placement stays behind the workspace boundary.
 */
export const AgentTracks = memo(function AgentTracks({
  agentId,
  parentAgentId,
}: {
  agentId: string;
  parentAgentId: string | null;
}): ReactElement | null {
  const { workspace, tabId } = usePaneContext();
  const { serverId, workspaceId } = workspace;
  const trackTargetKey = `${serverId}:${workspaceId}:${agentId}`;

  const hasSessionTracks = useSessionStore((state) => {
    const session = state.sessions[serverId];
    if ((session?.agentTasks.get(agentId)?.length ?? 0) > 0) return true;
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    if ((agent?.backgroundWork?.count ?? 0) > 0) return true;
    return hasAnyPaseoSubagent(state, serverId, agentId);
  });
  const hasDiffStat = useWorkspaceHasDiffStat(serverId, workspaceId);
  const hasProviderSubagents = useProviderSubagentStore(
    (state) => (state.descriptors.get(parentPrefix(serverId, agentId))?.size ?? 0) > 0,
  );
  const hasHeartbeats = useHasAgentHeartbeats(serverId, agentId);
  const hasPluginPills = useHasPluginComposerPills(serverId, workspaceId, agentId);
  const hasAnyTrack =
    parentAgentId !== null ||
    hasSessionTracks ||
    hasDiffStat ||
    hasProviderSubagents ||
    hasHeartbeats ||
    hasPluginPills;

  // Keep tracks mounted for the current target once activated so transient error states
  // (e.g. a failed background-work stop dismissal) stay visible if the summary count drops to 0.
  const [latchedTargetKey, setLatchedTargetKey] = useState<string | null>(null);
  const showTracks = hasAnyTrack || latchedTargetKey === trackTargetKey;

  useEffect(() => {
    if (hasAnyTrack && latchedTargetKey !== trackTargetKey) {
      setLatchedTargetKey(trackTargetKey);
    }
  }, [hasAnyTrack, latchedTargetKey, trackTargetKey]);

  // While the track bar is fast-pathed empty, still run post-switch provider subagent discovery so
  // provider subagents that were not yet loaded into the store populate and activate the bar.
  const providerSubagentRefreshClient = useSessionStore((state) => {
    if (showTracks) return null;
    const session = state.sessions[serverId];
    return session?.serverInfo?.features?.providerSubagents === true
      ? (session.client ?? null)
      : null;
  });
  const runAfterSwitch = useRunAfterWorkspaceSwitch();
  useEffect(() => {
    if (showTracks || !providerSubagentRefreshClient) return;
    return runAfterSwitch(() => {
      void refreshProviderSubagents(providerSubagentRefreshClient, serverId, agentId).catch(
        ignoreRefreshError,
      );
    });
  }, [agentId, providerSubagentRefreshClient, runAfterSwitch, serverId, showTracks]);

  if (!showTracks) {
    return null;
  }

  return (
    <AgentTracksContent
      agentId={agentId}
      parentAgentId={parentAgentId}
      workspace={workspace}
      tabId={tabId}
      trackTargetKey={trackTargetKey}
    />
  );
});

const AgentTracksContent = memo(function AgentTracksContent({
  agentId,
  parentAgentId,
  workspace,
  tabId,
  trackTargetKey,
}: {
  agentId: string;
  parentAgentId: string | null;
  workspace: WorkspaceRef;
  tabId: string;
  trackTargetKey: string;
}): ReactElement {
  const { serverId, workspaceId } = workspace;
  const subagentRows = useSubagentsForParent({ serverId, parentAgentId: agentId });
  const tasks = useSessionStore((state): TodoEntry[] | undefined =>
    state.sessions[serverId]?.agentTasks.get(agentId),
  );
  const archiveFinishedSubagents = useArchiveFinishedSubagents({
    serverId,
    parentAgentId: agentId,
    rows: subagentRows,
  });
  const backgroundWorkSummary = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return agent?.backgroundWork;
  });
  // The same turn state the tab reads, so a follow-up being sent turns both marks to running.
  const backgroundWorkBucket = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    const turnRunning =
      selectAgentTurnPresentation(session, agentId).isActive ||
      isAgentTurnRunning({ status: agent?.status });
    if (turnRunning) return "running";
    return agent && isAgentBusy(agent) ? "waiting" : null;
  });
  const backgroundModel = useMemo(
    () => createHostBackgroundWorkModel(serverId, agentId),
    [serverId, agentId],
  );
  const isCompact = useIsCompactFormFactor();
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const canDetachSubagents = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentDetach === true,
  );
  const archiveSubagent = useArchiveSubagent();
  const archiveProviderSubagent = useArchiveProviderSubagent(serverId);
  const detachSubagent = useDetachSubagent();
  const openSubagentTarget = useCallback(
    (target: WorkspaceTabTarget) => {
      openPreferredWorkspaceTarget({
        workspaceKey: workspace.key,
        target,
        source: "subagents",
        preferences: openInSidePane,
        parentTabId: tabId,
      });
    },
    [openInSidePane, tabId, workspace.key],
  );
  const handleOpenSubagent = useCallback(
    ({ serverId: targetServerId, agentId: subagentId }: AgentAddress) => {
      const session = useSessionStore.getState().sessions[targetServerId];
      const agent = session?.agents.get(subagentId) ?? session?.agentDetails.get(subagentId);
      // A subagent in another workspace lives in that workspace's tabs.
      if (
        isInOtherWorkspace({
          serverId,
          workspaceId,
          rowServerId: targetServerId,
          rowWorkspaceId: agent?.workspaceId,
        })
      ) {
        navigateToAgent({ serverId: targetServerId, agentId: subagentId });
        return;
      }
      openSubagentTarget({ kind: "agent", agentId: subagentId });
    },
    [openSubagentTarget, serverId, workspaceId],
  );
  const handleOpenProviderSubagent = useCallback(
    (ownerAgentId: string, subagentId: string) => {
      openSubagentTarget({
        kind: "provider_subagent",
        parentAgentId: ownerAgentId,
        subagentId,
      });
    },
    [openSubagentTarget],
  );
  const sheetTabFor = useSubagentSheetTab(workspace.key, tabId);
  const trackViewportRef = useRef<View | null>(null);
  const handleOpenChanges = useCallback(() => {
    openComposerChanges({
      isCompact,
      workspaceKey: workspace.key,
      preferences: openInSidePane,
    });
  }, [isCompact, openInSidePane, workspace.key]);

  return (
    <ComposerTrackBar trackViewportRef={trackViewportRef}>
      {/* Track instances stay mounted across agent switches; each pill resets its own panel on targetKey. */}
      <BackgroundWorkTrack
        targetKey={trackTargetKey}
        model={backgroundModel}
        summary={backgroundWorkSummary}
        bucket={backgroundWorkBucket}
      />
      <AgentHeartbeatsTrack serverId={serverId} agentId={agentId} />
      {parentAgentId ? <ParentAgentPill serverId={serverId} parentAgentId={parentAgentId} /> : null}
      <AgentTaskList targetKey={trackTargetKey} tasks={tasks} />
      <SubagentsTrack
        targetKey={trackTargetKey}
        serverId={serverId}
        workspaceId={workspaceId}
        rows={subagentRows}
        onOpenSubagent={handleOpenSubagent}
        onOpenProviderSubagent={handleOpenProviderSubagent}
        sheetTabFor={sheetTabFor}
        onArchiveSubagent={archiveSubagent}
        onArchiveProviderSubagent={archiveProviderSubagent}
        onArchiveFinished={archiveFinishedSubagents.archiveFinished}
        archiveFinishedStatus={archiveFinishedSubagents.status}
        onDetachSubagent={canDetachSubagents ? detachSubagent : undefined}
      />
      <PluginComposerPillItems
        serverId={serverId}
        workspaceId={workspaceId}
        agentId={agentId}
        fallbackAnchorRef={trackViewportRef}
      />
      <PluginComposerPills
        serverId={serverId}
        workspaceId={workspaceId}
        agentId={agentId}
        compact={isCompact}
      />
      <WorkspaceDiffStatPill
        serverId={serverId}
        workspaceId={workspaceId}
        onPress={handleOpenChanges}
      />
    </ComposerTrackBar>
  );
});
