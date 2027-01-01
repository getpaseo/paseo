import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { DiffStat } from "@/components/diff-stat";
import { TreeRailToggle } from "@/components/tree-rail-toggle";
import type { CheckoutStatusPayload } from "@/git/use-status-query";
import type { WorkingDiffComparison } from "@/git/working-diff-comparison";
import { WorkspaceBaseBranchPicker } from "@/git/workspace-base-branch-picker";
import type { ChangesPanelView } from "./changes-view";
import { ChangesToolbarRow } from "./toolbar-row";
import { ViewMenu } from "./view-menu";

/** Which changes the panel lists, and how many lines they touch. */
export interface ChangesComparison {
  mode: WorkingDiffComparison;
  onSelectMode: (mode: WorkingDiffComparison) => void;
  /** The branch the committed changes are measured against. */
  baseRef: string | undefined;
  committedDescription: string | undefined;
  /** Null until the diff has loaded. */
  stat: { additions: number; deletions: number } | null;
}

export function ChangesRow({
  serverId,
  workspaceId,
  cwd,
  checkout,
  comparison,
  view,
  compact,
}: {
  serverId: string;
  workspaceId: string;
  cwd: string;
  checkout: Extract<CheckoutStatusPayload, { isGit: true }>;
  comparison: ChangesComparison;
  view: ChangesPanelView;
  compact: boolean;
}) {
  const { baseRef } = comparison;
  // Only a worktree is measured against a base of its own, and uncommitted changes against none.
  const comparesToBase = checkout.isPaseoOwnedWorktree && comparison.mode !== "uncommitted";
  // The tree toggle is the row's last control where there is one. Without it the picker is.
  const lastControl = view.treeToggle ? "glyph" : "label";
  const controls = (
    <>
      {baseRef && comparesToBase ? (
        <WorkspaceBaseBranchPicker
          serverId={serverId}
          workspaceId={workspaceId}
          cwd={cwd}
          baseRef={baseRef}
          hasRemote={checkout.hasRemote}
          endsRow={lastControl === "label"}
        />
      ) : null}
      {view.treeToggle ? (
        <TreeRailToggle
          visible={view.treeToggle.visible}
          testID="changes-toggle-tree"
          onToggle={view.treeToggle.onToggle}
        />
      ) : null}
    </>
  );
  return (
    <ChangesToolbarRow
      compact={compact}
      testID="changes-header"
      trailing={lastControl}
      controls={controls}
    >
      <ViewMenu comparison={comparison} view={view} />
      <ChangesSummary conflictedCount={checkout.conflictedCount ?? 0} stat={comparison.stat} />
    </ChangesToolbarRow>
  );
}

/** Conflicted files have to be dealt with before the size of the diff means anything. */
function ChangesSummary({
  conflictedCount,
  stat,
}: {
  conflictedCount: number;
  stat: ChangesComparison["stat"];
}) {
  const { t } = useTranslation();
  if (conflictedCount > 0) {
    return (
      <Text style={styles.conflicts} testID="changes-conflicts" numberOfLines={1}>
        {t("workspace.git.diff.conflicts", { count: conflictedCount })}
      </Text>
    );
  }
  if (!stat || stat.additions + stat.deletions === 0) {
    return null;
  }
  return (
    <DiffStat
      additions={stat.additions}
      deletions={stat.deletions}
      testID="changes-selected-diff-stat"
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  conflicts: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusDanger,
  },
}));
