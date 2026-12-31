import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { isAgentBusy, isAgentTurnRunning } from "@getpaseo/protocol/agent-state-bucket";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { View } from "react-native";
import { BackgroundWorkTrack, createHostBackgroundWorkModel } from "@/background-work";
import { WorkspaceDiffStatPill } from "@/composer/diff-stat-pill";
import { AgentTaskList } from "@/composer/task-list";
import { ComposerTrackBar } from "@/composer/tracks";
import { ComposerPrWatch, useComposerPrWatchHint } from "@/git/pull-request-panel/composer-watch";
import { useWorkspaceHasDiffStat } from "@/composer/workspace-diff-stat";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSettings } from "@/hooks/use-settings";
import { usePaneContext } from "@/panels/pane-context";
import {
  PluginComposerPillItems,
  PluginComposerPills,
  useHasPluginComposerPillItems,
  useHasPluginComposerPills,
} from "@/plugins";
import { AgentHeartbeatsTrack } from "@/schedules/agent-heartbeats-track";
import { useHasAgentHeartbeats } from "@/schedules/live-heartbeats";
import { selectAgentTurnPresentation, useSessionStore } from "@/stores/session-store";
import {
  useArchiveFinishedSubagents,
  useArchiveProviderSubagent,
  useArchiveSubagent,
  useDetachSubagent,
  useHasSubagentsForParent,
  useRefreshProviderSubagents,
  useSubagentSheetTab,
  useSubagentsForParent,
} from "@/subagents";
import { ParentAgentPill } from "@/subagents/parent";
import { SubagentsTrack } from "@/subagents/track";
import { isInOtherWorkspace } from "@/subagents/workspace-meta";
import type { TodoEntry } from "@/types/stream";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openPreferredWorkspaceTarget } from "@/workspace-tabs/open-beside";
import { openComposerChanges } from "@/workspace-tabs/open-supporting-view";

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

  // Single owner for provider subagent discovery across both empty and populated track states.
  useRefreshProviderSubagents({ serverId, parentAgentId: agentId });

  const hasAgentSessionTracks = useSessionStore((state) => {
    const session = state.sessions[serverId];
    if ((session?.agentTasks.get(agentId)?.length ?? 0) > 0) return true;
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return (agent?.backgroundWork?.count ?? 0) > 0;
  });
  const hasSubagents = useHasSubagentsForParent({ serverId, parentAgentId: agentId });
  const hasDiffStat = useWorkspaceHasDiffStat(serverId, workspaceId);
  const hasHeartbeats = useHasAgentHeartbeats(serverId, agentId);
  const hasPluginPillItems = useHasPluginComposerPillItems(serverId);
  const hasPluginButtons = useHasPluginComposerPills(serverId, workspaceId, agentId);
  const watchablePr = useComposerPrWatchHint(serverId, workspaceId, agentId);
  const hasAnyTrack =
    watchablePr !== null ||
    parentAgentId !== null ||
    hasAgentSessionTracks ||
    hasSubagents ||
    hasDiffStat ||
    hasHeartbeats ||
    hasPluginPillItems ||
    hasPluginButtons;

  // Keep tracks mounted for the current target once activated so transient error states
  // (e.g. a failed background-work stop dismissal) stay visible if the summary count drops to 0.
  const [latchedTargetKey, setLatchedTargetKey] = useState<string | null>(null);
  const showTracks = hasAnyTrack || latchedTargetKey === trackTargetKey;

  useEffect(() => {
    if (hasAnyTrack && latchedTargetKey !== trackTargetKey) {
      setLatchedTargetKey(trackTargetKey);
    }
  }, [hasAnyTrack, latchedTargetKey, trackTargetKey]);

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
  const subagentRows = useSubagentsForParent(
    { serverId, parentAgentId: agentId },
    { refresh: false },
  );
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
      <ComposerPrWatch
        serverId={serverId}
        workspaceId={workspaceId}
        agentId={agentId}
        backgroundWork={backgroundModel}
      />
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
