import { useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { ComboboxItem, type ComboboxOption } from "@/components/ui/combobox";
import { getForgePresentation } from "@/git/forge";
import { PullRequestStateIcon } from "@/git/pull-request-state-icon";
import { useCompactTimeAgo } from "@/hooks/use-time-ago";
import { ICON_SIZE } from "@/styles/theme";
import { pickerItemLabel, type PickerItem } from "../../new-workspace-picker-item";
import type { ExistingWorktree } from "../existing-worktrees";
import { branchIcon, pullRequestIcon } from "./icons";

interface OptionRowState {
  option: ComboboxOption;
  selected: boolean;
  active: boolean;
  onPress: () => void;
}

function IconBox({ children }: { children: ReactElement }): ReactElement {
  return <View style={styles.iconBox}>{children}</View>;
}

const branchLeading = <IconBox>{branchIcon}</IconBox>;
const pullRequestLeading = <IconBox>{pullRequestIcon}</IconBox>;

type PullRequestState = "open" | "merged" | "closed";
const PULL_REQUEST_STATES: Record<string, PullRequestState> = {
  open: "open",
  opened: "open",
  merged: "merged",
  closed: "closed",
};

function PullRequestLeading({ state }: { state: string }): ReactElement {
  const known = PULL_REQUEST_STATES[state.toLowerCase()];
  if (!known) return pullRequestLeading;
  return (
    <IconBox>
      <PullRequestStateIcon state={known} size={ICON_SIZE.sm} />
    </IconBox>
  );
}

function WorktreeAge({ createdAt }: { createdAt: Date | null }): ReactElement {
  return <Text style={styles.divergenceLabel}>{useCompactTimeAgo(createdAt)}</Text>;
}

export function WorktreeOption({
  option,
  selected,
  active,
  onPress,
  worktree,
  disabled,
}: OptionRowState & { worktree: ExistingWorktree | undefined; disabled: boolean }): ReactElement {
  const createdAt = worktree?.createdAt ?? null;
  const trailingSlot = useMemo(() => <WorktreeAge createdAt={createdAt} />, [createdAt]);
  if (!worktree) return <View key={option.id} />;
  return (
    <ComboboxItem
      testID={`new-workspace-worktree-picker-option-${worktree.name}`}
      label={worktree.name}
      selected={selected}
      active={active}
      disabled={disabled}
      onPress={onPress}
      leadingSlot={branchLeading}
      trailingSlot={trailingSlot}
    />
  );
}

/** Where a branch is already checked out, when checking it out means working there. */
export type BranchHolder = "project-directory" | "worktree" | null;

export function RefOption({
  option,
  selected,
  active,
  onPress,
  item,
  heldIn,
  disabled,
}: OptionRowState & {
  item: PickerItem | undefined;
  heldIn: BranchHolder;
  disabled: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const branchNote = item?.kind === "branch" ? item.divergenceLabel : undefined;
  const heldLabel = {
    "project-directory": t("newWorkspace.refPicker.inProjectDirectory"),
    worktree: t("newWorkspace.refPicker.inWorktree"),
  };
  const divergenceLabel = heldIn ? heldLabel[heldIn] : branchNote;
  const trailingSlot = useMemo(
    () =>
      divergenceLabel ? <Text style={styles.divergenceLabel}>{divergenceLabel}</Text> : undefined,
    [divergenceLabel],
  );
  const pullRequestState = item?.kind === "github-pr" ? item.item.state : null;
  const pullRequestLeadingSlot = useMemo(
    () => (pullRequestState === null ? undefined : <PullRequestLeading state={pullRequestState} />),
    [pullRequestState],
  );
  if (!item) return <View key={option.id} />;

  if (item.kind === "branch") {
    return (
      <ComboboxItem
        testID={`new-workspace-ref-picker-branch-${item.name}`}
        label={item.name}
        selected={selected}
        active={active}
        disabled={disabled}
        onPress={onPress}
        leadingSlot={branchLeading}
        trailingSlot={trailingSlot}
        accessibilityLabel={item.accessibilityLabel}
      />
    );
  }
  // The number is the row's identity and the title its name, so they read as two things.
  const { numberPrefix } = getForgePresentation(item.item.forge ?? "github");
  return (
    <ComboboxItem
      testID={`new-workspace-ref-picker-pr-${item.item.number}`}
      labelPrefix={`${numberPrefix}${item.item.number}`}
      label={item.item.title}
      selected={selected}
      active={active}
      disabled={disabled}
      onPress={onPress}
      leadingSlot={pullRequestLeadingSlot}
      accessibilityLabel={pickerItemLabel(item)}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  iconBox: {
    width: theme.iconSize.md,
    height: theme.iconSize.md,
    alignItems: "center",
    justifyContent: "center",
  },
  divergenceLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
}));
