import { RowActions } from "./row-actions";
import { isIOS } from "@/constants/platform";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";
import UsersRound from "lucide-react-native/icons/users-round";
import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { useHosts } from "@/runtime/host-runtime";
import { DEFAULT_HOST_ICON, type HostBadgeModel } from "@/hosts/appearance";
import { useHostBadges } from "@/hosts/use-host-badges";
import {
  selectWorkspaceMetaFacts,
  WorkspaceMetaLine,
} from "@/components/sidebar/workspace-meta-row";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { memo, useCallback, useMemo, type ReactElement, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import Archive from "lucide-react-native/icons/archive";
import Unlink from "lucide-react-native/icons/unlink";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useProviderIcon } from "@/components/provider-icons";
import { ComposerTrackActions, ComposerTrackPill, ComposerTrackRow } from "@/composer/tracks";
import { useMenuContext } from "@/components/ui/menu";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { ToolbarButton, paneContentToolbarIconSize } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import {
  WorkspaceTabIcon,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import type { Theme } from "@/styles/theme";
import { AfterWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import { AgentFactsCatalog, useAgentFactsLine } from "@/panels/agent-facts-line";
import { getPanelManifest } from "@/panels/panel-manifest";
import { useSheetPanePage } from "@/screens/workspace/sheet-pane";
import type { SheetTab } from "@/stores/workspace-layout-store";
import { isFinishedSubagent } from "./archive-finished";
import type { PaseoSubagentRow, SubagentRow } from "./select";
import type { ArchiveFinishedStatus } from "./use-archive-finished";
import { isInOtherWorkspace, selectSubagentMetaItems } from "./workspace-meta";
import {
  buildSubagentPillPresentation,
  buildSubagentRowPresentationData,
  countFinishedSubagents,
} from "./track-presentation";

const ThemedGroup = withUnistyles(UsersRound);
const stateLabels = {
  needs_input: "sidebar.statusBucket.needsInput",
  failed: "sidebar.statusBucket.failed",
  attention: "sidebar.statusBucket.readyToReview",
  running: "sidebar.statusBucket.working",
  waiting: "sidebar.statusBucket.waiting",
  done: "sidebar.statusBucket.done",
} as const satisfies Record<SidebarStateBucket, string>;

const ThemedArchive = withUnistyles(Archive);
const ThemedUnlink = withUnistyles(Unlink);

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

const groupIcon = isIOS ? <ThemedGroup size={16} uniProps={foregroundColorMapping} /> : undefined;
export interface SubagentsTrackProps {
  targetKey?: string;
  serverId: string;
  /** The workspace whose pane lists these subagents; rows from elsewhere say where they run. */
  workspaceId: string;
  rows: SubagentRow[];
  onOpenSubagent: (address: AgentAddress) => void;
  onOpenProviderSubagent: (parentAgentId: string, subagentId: string) => void;
  /**
   * The sheet a row opens, or null when it opens as a tab. A sheet replaces the list in place and
   * Back returns to it; a tab replaces the list's pane, so choosing it ends the list.
   */
  sheetTabFor: (row: SubagentRow) => SheetTab | null;
  onArchiveSubagent: (address: AgentAddress) => void;
  onArchiveProviderSubagent?: (parentAgentId: string, subagentId: string) => void;
  onArchiveFinished?: () => void;
  archiveFinishedStatus?: ArchiveFinishedStatus;
  onDetachSubagent?: (address: AgentAddress) => void;
}

const IDLE_ARCHIVE_FINISHED_STATUS: ArchiveFinishedStatus = { kind: "idle" };

const ROW_ICON_SIZE = 14;

function useRowPresentation(row: SubagentRow, serverId: string): WorkspaceTabPresentation {
  const icon = useProviderIcon(row.provider, serverId);
  const data = buildSubagentRowPresentationData(row);
  return {
    ...data,
    tooltip: data.label,
    modified: false,
    showCloseButton: getPanelManifest(data.kind).showCloseButton,
    icon,
  };
}

export const SubagentsTrack = memo(function SubagentsTrack(
  props: SubagentsTrackProps,
): ReactElement | null {
  if (props.rows.length === 0) {
    return null;
  }
  return <SubagentsTrackContent {...props} />;
});

function SubagentsTrackContent({
  targetKey,
  serverId,
  workspaceId,
  rows,
  onOpenSubagent,
  onOpenProviderSubagent,
  sheetTabFor,
  onArchiveSubagent,
  onArchiveProviderSubagent,
  onArchiveFinished,
  archiveFinishedStatus = IDLE_ARCHIVE_FINISHED_STATUS,
  onDetachSubagent,
}: SubagentsTrackProps): ReactElement {
  const { t } = useTranslation();
  const sheetPanePage = useSheetPanePage();
  const hostBadges = useHostBadges({ enabled: true });
  const currentProjectId = useWorkspaceFields(serverId, workspaceId, selectProjectId);

  const pill = buildSubagentPillPresentation(t, rows);
  const finishedCount = countFinishedSubagents(rows);
  const isArchiveFinishedFailed = archiveFinishedStatus.kind === "failed";
  const showArchiveFinished = finishedCount > 0 || isArchiveFinishedFailed;
  const closesOnArchiveFinished = rows.length === finishedCount;
  const sheets = rows.map(sheetTabFor);
  const pages = sheets.flatMap((sheet) => (sheet ? [sheetPanePage(sheet)] : []));

  return (
    <>
      {/* The panel mounts its rows on open; their catalogs load after the switch settles. */}
      {rows.map((row) =>
        row.kind === "paseo" ? (
          <AfterWorkspaceSwitch key={`${row.address.serverId}:${row.id}`}>
            <AgentFactsCatalog serverId={row.address.serverId} agentId={row.id} />
          </AfterWorkspaceSwitch>
        ) : null,
      )}
      <ComposerTrackPill
        targetKey={targetKey}
        pages={pages}
        testID="subagents-track-header"
        segments={pill.segments}
        accessibilityLabel={pill.accessibilityLabel}
        leading={groupIcon}
        panelTitle={isIOS ? `${t("subagents.title")} · ${rows.length}` : t("subagents.title")}
      >
        {showArchiveFinished && onArchiveFinished ? (
          <ComposerTrackActions divided={rows.length > 0}>
            <ArchiveFinishedRow
              status={archiveFinishedStatus}
              closesOnSelect={closesOnArchiveFinished}
              onPress={onArchiveFinished}
            />
          </ComposerTrackActions>
        ) : null}
        {rows.map((row, index) => (
          <SubagentsTrackRow
            key={row.kind === "paseo" ? `${row.address.serverId}:${row.id}` : row.id}
            row={row}
            serverId={serverId}
            workspaceId={workspaceId}
            currentProjectId={currentProjectId}
            hostBadges={hostBadges}
            onOpenSubagent={onOpenSubagent}
            onOpenProviderSubagent={onOpenProviderSubagent}
            sheetTabId={sheets[index]?.tab.tabId ?? null}
            onArchiveSubagent={onArchiveSubagent}
            onArchiveProviderSubagent={onArchiveProviderSubagent}
            onDetachSubagent={onDetachSubagent}
          />
        ))}
      </ComposerTrackPill>
    </>
  );
}

/**
 * Bulk archive, as a row above the list rather than an icon next to the count. The pill has no
 * header to hang an icon off, and a destructive-ish action reads better with its name attached.
 */
function ArchiveFinishedRow({
  status,
  closesOnSelect,
  onPress,
}: {
  status: ArchiveFinishedStatus;
  closesOnSelect: boolean;
  onPress: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const { setOpen } = useMenuContext("ArchiveFinishedRow");

  const handlePress = useCallback(() => {
    onPress();
    if (closesOnSelect) {
      setOpen(false);
    }
  }, [closesOnSelect, onPress, setOpen]);

  const renderRow = useCallback(
    ({ active }: { active: boolean }) => (
      <>
        <ThemedArchive
          size={ROW_ICON_SIZE}
          uniProps={active ? foregroundColorMapping : foregroundMutedColorMapping}
        />
        <Text style={styles.rowLabel} numberOfLines={1}>
          {t("subagents.archiveFinishedAction")}
        </Text>
        {status.kind === "failed" ? (
          <Text style={styles.rowTrailing} testID="subagents-track-archive-failed">
            {t("subagents.archiveFinishedRetry", {
              failed: status.failedCount,
              total: status.totalCount,
            })}
          </Text>
        ) : null}
      </>
    ),
    [status, t],
  );

  return (
    <ComposerTrackRow
      accessibilityLabel={t("subagents.archiveFinishedAction")}
      testID="subagents-track-archive-finished"
      // Dispatch synchronously across all platforms (bypassing MenuContext's iOS teardown delay),
      // then close immediately when zero rows remain.
      closeOnSelect={false}
      onPress={handlePress}
    >
      {renderRow}
    </ComposerTrackRow>
  );
}

interface SubagentsTrackRowProps {
  serverId: string;
  workspaceId: string;
  currentProjectId: string | null;
  hostBadges: ReadonlyMap<string, HostBadgeModel>;
  row: SubagentRow;
  onOpenSubagent: (address: AgentAddress) => void;
  onOpenProviderSubagent: (parentAgentId: string, subagentId: string) => void;
  /** The sheet page the row opens in place of the list, when it opens in a sheet. */
  sheetTabId: string | null;
  onArchiveSubagent: (address: AgentAddress) => void;
  onArchiveProviderSubagent?: (parentAgentId: string, subagentId: string) => void;
  onDetachSubagent?: (address: AgentAddress) => void;
}

function SubagentsTrackRow({
  serverId,
  workspaceId,
  currentProjectId,
  hostBadges,
  row,
  onOpenSubagent,
  onOpenProviderSubagent,
  sheetTabId,
  onArchiveSubagent,
  onArchiveProviderSubagent,
  onDetachSubagent,
}: SubagentsTrackRowProps): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const revealsWithoutHover = useRevealsWithoutHover();
  const rowServerId = row.kind === "paseo" ? row.address.serverId : serverId;
  const hostLabel = useHosts().find((host) => host.serverId === rowServerId)?.label ?? rowServerId;
  const presentation = useRowPresentation(row, rowServerId);
  const displayLabel =
    presentation.titleState === "loading" ? t("common.states.loading") : presentation.label;
  const state = presentation.statusBucket;
  const stateLabel = isIOS && state ? t(stateLabels[state]) : null;
  const showProviderArchive =
    row.kind === "provider" && isFinishedSubagent(row) && Boolean(onArchiveProviderSubagent);
  const handlePress = useCallback(() => {
    if (row.kind === "provider") {
      onOpenProviderSubagent(row.parentAgentId, row.id);
    } else {
      onOpenSubagent(row.address);
    }
  }, [onOpenProviderSubagent, onOpenSubagent, row]);
  const handleArchivePress = useCallback(() => {
    if (row.kind === "paseo") {
      onArchiveSubagent(row.address);
    } else if (isFinishedSubagent(row)) {
      onArchiveProviderSubagent?.(row.parentAgentId, row.id);
    }
  }, [onArchiveProviderSubagent, onArchiveSubagent, row]);
  const handleDetachPress = useCallback(() => {
    if (row.kind === "paseo") onDetachSubagent?.(row.address);
  }, [onDetachSubagent, row]);
  const actionsAlwaysVisible = revealsWithoutHover;

  const renderRow = useCallback(
    ({ active }: { active: boolean }) => (
      <>
        <View style={isIOS ? styles.agent : undefined}>
          <WorkspaceTabIcon
            presentation={presentation}
            backdrop={active ? "surface2" : "surface1"}
          />
        </View>
        <View style={styles.rowText}>
          <Text style={styles.rowTitle} numberOfLines={isIOS ? 2 : 1}>
            {displayLabel}
          </Text>
          {stateLabel ? (
            <Text
              style={[
                styles.state,
                state === "running" && styles.running,
                state === "failed" && styles.failed,
                state === "needs_input" && styles.request,
              ]}
            >
              {stateLabel}
            </Text>
          ) : null}
          {row.kind === "paseo" ? (
            <>
              <SubagentLocation
                row={row}
                serverId={serverId}
                workspaceId={workspaceId}
                currentProjectId={currentProjectId}
                hostBadge={hostBadges.get(rowServerId) ?? null}
                hostLabel={hostLabel}
                compact={isCompact}
              />
              <PaseoSubagentFacts serverId={rowServerId} agentId={row.id} />
            </>
          ) : (
            <SubagentFacts rowId={row.id} text={presentation.subtitle} />
          )}
        </View>
        {!isIOS && (row.kind === "paseo" || showProviderArchive) ? (
          <SubagentRowActions
            rowId={row.id}
            displayLabel={displayLabel}
            compact={isCompact}
            visible={actionsAlwaysVisible || active}
            onDetachPress={row.kind === "paseo" && onDetachSubagent ? handleDetachPress : undefined}
            onArchivePress={handleArchivePress}
          />
        ) : null}
      </>
    ),
    [
      actionsAlwaysVisible,
      state,
      stateLabel,
      displayLabel,
      handleArchivePress,
      handleDetachPress,
      isCompact,
      onDetachSubagent,
      presentation,
      row,
      showProviderArchive,
      serverId,
      workspaceId,
      currentProjectId,
      hostBadges,
      rowServerId,
      hostLabel,
    ],
  );

  const task = (
    <ComposerTrackRow
      accessibilityLabel={stateLabel ? `${displayLabel}, ${stateLabel}` : displayLabel}
      testID={`subagents-track-row-${row.id}`}
      opensPage={sheetTabId ?? undefined}
      onPress={handlePress}
    >
      {renderRow}
    </ComposerTrackRow>
  );
  if (!isIOS || (row.kind !== "paseo" && !showProviderArchive)) return task;
  return (
    <RowActions
      rowId={row.id}
      displayLabel={displayLabel}
      onDetachPress={row.kind === "paseo" && onDetachSubagent ? handleDetachPress : undefined}
      onArchivePress={handleArchivePress}
    >
      {task}
    </RowActions>
  );
}

/**
 * Where a subagent runs, when that is not where its parent does. A row in this workspace says
 * nothing. A row elsewhere gets the workspace's meta line — host, project, branch, change request,
 * CI, diff — and a row whose workspace this client does not know falls back to the host name,
 * which is all the row could say before it knew about workspaces.
 */
function SubagentLocation({
  row,
  serverId,
  workspaceId,
  currentProjectId,
  hostBadge,
  hostLabel,
  compact,
}: {
  row: PaseoSubagentRow;
  serverId: string;
  workspaceId: string;
  currentProjectId: string | null;
  hostBadge: HostBadgeModel | null;
  hostLabel: string;
  compact: boolean;
}) {
  const rowServerId = row.address.serverId;
  const crossHost = rowServerId !== serverId;
  const elsewhere = isInOtherWorkspace({
    serverId,
    workspaceId,
    rowServerId,
    rowWorkspaceId: row.workspaceId,
  });
  const facts = useWorkspaceFields(
    elsewhere ? rowServerId : null,
    elsewhere ? (row.workspaceId ?? null) : null,
    selectWorkspaceMetaFacts,
  );
  const items = useMemo(
    () =>
      selectSubagentMetaItems({
        facts,
        currentProjectId,
        crossHost,
        compact,
      }),
    [facts, currentProjectId, crossHost, compact],
  );
  // The sidebar's badge rules hide the local daemon, and a host the user chose to hide. A row on
  // another host always says which one, so it falls back to a plain labelled badge.
  const badge = useMemo(
    () =>
      hostBadge ??
      (crossHost
        ? {
            serverId: rowServerId,
            label: hostLabel,
            color: "none" as const,
            icon: DEFAULT_HOST_ICON,
            showLabel: true,
          }
        : null),
    [hostBadge, crossHost, rowServerId, hostLabel],
  );

  if (!items) {
    return <SubagentFacts rowId={row.id} text={crossHost ? hostLabel : ""} />;
  }
  if (items.length === 0) return null;
  return (
    <View testID={`subagents-track-row-meta-${row.id}`}>
      <WorkspaceMetaLine items={items} hostBadge={badge} />
    </View>
  );
}

function selectProjectId(workspace: { projectId: string | null }): string | null {
  return workspace.projectId;
}

/** The same facts line the agent's sheet shows when it opens without its composer. */
function PaseoSubagentFacts({ serverId, agentId }: { serverId: string; agentId: string }) {
  const text = useAgentFactsLine(serverId, agentId);
  return <SubagentFacts rowId={agentId} text={text} />;
}

function SubagentFacts({ rowId, text }: { rowId: string; text: string | null }) {
  if (!text) return null;
  return (
    <Text
      style={styles.rowFacts}
      numberOfLines={isIOS ? 2 : 1}
      testID={`subagents-track-row-facts-${rowId}`}
    >
      {text}
    </Text>
  );
}

function SubagentRowActions({
  rowId,
  displayLabel,
  compact,
  visible,
  onDetachPress,
  onArchivePress,
}: {
  rowId: string;
  displayLabel: string;
  compact: boolean;
  visible: boolean;
  onDetachPress?: () => void;
  onArchivePress: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const iconSize = paneContentToolbarIconSize(compact);
  return (
    <View
      style={visible ? styles.actionClusterVisible : styles.actionClusterHidden}
      pointerEvents={visible ? "auto" : "none"}
    >
      {onDetachPress ? (
        <SubagentActionButton
          label={t("subagents.detachAction", { label: displayLabel })}
          tooltipLabel={t("subagents.detachTooltip")}
          compact={compact}
          onPress={onDetachPress}
          testID={`subagents-track-detach-${rowId}`}
        >
          <ThemedUnlink size={iconSize} uniProps={mutedIconColorMapping} />
        </SubagentActionButton>
      ) : null}
      <SubagentActionButton
        label={t("subagents.archiveAction", { label: displayLabel })}
        tooltipLabel={t("subagents.archiveTooltip")}
        compact={compact}
        onPress={onArchivePress}
        testID={`subagents-track-archive-${rowId}`}
      >
        <ThemedArchive size={iconSize} uniProps={mutedIconColorMapping} />
      </SubagentActionButton>
    </View>
  );
}

/** The standard icon action, with a tooltip that names the action without repeating the row. */
function SubagentActionButton({
  label,
  tooltipLabel,
  compact,
  onPress,
  testID,
  children,
}: {
  label: string;
  tooltipLabel: string;
  compact: boolean;
  onPress: () => void;
  testID: string;
  children: ReactNode;
}): ReactElement {
  const tooltip = useMemo(
    () => <Text style={styles.tooltipText}>{tooltipLabel}</Text>,
    [tooltipLabel],
  );
  return (
    <ToolbarButton
      label={label}
      tooltip={tooltip}
      tooltipSide="top"
      compact={compact}
      onPress={onPress}
      testID={testID}
    >
      {children}
    </ToolbarButton>
  );
}

const styles = StyleSheet.create((theme) => ({
  // `flexBasis: "auto"` rather than `flex: 1`: a zero-basis label contributes nothing to the row's
  // intrinsic width, so the panel measures itself at its floor and truncates every label at once.
  rowLabel: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "auto",
    minWidth: 0,
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  // Title over facts. The facts sit under the title rather than beside it, so a long task name
  // keeps the row's full width and neither line truncates the other.
  agent: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface3,
  },
  state: { fontSize: 14, color: theme.colors.foregroundMuted, fontWeight: "500" },
  running: { color: theme.colors.accentBright },
  failed: { color: theme.colors.statusDanger },
  request: { color: theme.colors.statusWarning },
  rowText: {
    ...(isIOS ? { gap: 3, paddingVertical: 4 } : {}),
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "auto",
    minWidth: 0,
  },
  rowTitle: {
    fontSize: isIOS ? 17 : theme.fontSize.base,
    ...(isIOS ? { fontWeight: "500" } : {}),
    color: theme.colors.foreground,
  },
  rowFacts: {
    fontSize: isIOS ? 13 : theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  // Progress on the archive row. It shrinks twice as fast as the label, so a long retry count
  // gives way first instead of squeezing the thing that names the row.
  rowTrailing: {
    flexShrink: 2,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  actionClusterVisible: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    opacity: 1,
  },
  actionClusterHidden: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    opacity: 0,
  },
  tooltipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
}));
