import { Fragment, useCallback, useMemo } from "react";
import { View, Text, Pressable, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import GitBranch from "lucide-react-native/icons/git-branch";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  bySizing,
  HEADER_CONTROL_HEIGHT,
  HEADER_CONTROL_TOUCH_REACH,
} from "@/components/ui/control-geometry";
import { FOCUS_RING_INSET } from "@/components/ui/icon-button-chrome";
import { extraMutedIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import type { GitAction, GitActionDetail, GitActions } from "@/git/policy";
import { useGitActionRunner } from "@/git/use-actions";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { formatTimeAgo } from "@/utils/time";

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedGitBranch = withUnistyles(GitBranch);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const spinnerMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function describeDetail(detail: GitActionDetail | undefined, t: TFunction): string | undefined {
  if (!detail) {
    return undefined;
  }
  if (detail.kind === "text") {
    return detail.text;
  }
  return t("workspace.git.branch.fetchedAgo", { time: formatTimeAgo(new Date(detail.at)) });
}

function GitActionMenuItem({
  action,
  onSelect,
}: {
  action: GitAction;
  onSelect: (action: GitAction) => void;
}) {
  const { t } = useTranslation();
  const { detail } = action;
  const handleSelect = useCallback(() => onSelect(action), [onSelect, action]);
  return (
    <DropdownMenuItem
      testID={`changes-menu-${action.id}`}
      leading={action.icon}
      disabled={action.disabled}
      muted={Boolean(action.unavailableMessage)}
      description={describeDetail(detail, t)}
      descriptionTone={detail?.kind === "text" ? detail.tone : "muted"}
      status={action.status}
      pendingLabel={action.pendingLabel}
      successLabel={action.successLabel}
      closeOnSelect={
        action.status === "idle" && (action.id === "view-pr" || action.id === "watch-pr")
      }
      onSelect={handleSelect}
    >
      {action.label}
    </DropdownMenuItem>
  );
}

function GitActionMenuContent({
  actions,
  onSelect,
}: {
  actions: GitAction[];
  onSelect: (action: GitAction) => void;
}) {
  return (
    <DropdownMenuContent align="end" testID="changes-primary-cta-menu">
      {actions.map((action, index) => (
        <Fragment key={action.id}>
          {action.startsGroup && index > 0 ? <DropdownMenuSeparator /> : null}
          <GitActionMenuItem action={action} onSelect={onSelect} />
        </Fragment>
      ))}
    </DropdownMenuContent>
  );
}

/**
 * The next Git action for the checkout, with every other one in its menu. The label always names
 * the action, so a running or finished one never resizes the button: a spinner takes the icon's
 * place, and the result is reported by a toast.
 */
export function GitActionsSplitButton({ gitActions }: { gitActions: GitActions }) {
  const { t } = useTranslation();
  const runGitAction = useGitActionRunner();
  const { primary, secondary } = gitActions;

  if (secondary.length === 0) {
    return null;
  }

  // COMPAT(checkoutRemoteOps): added in v0.23.0, remove after 2027-06-28. An older daemon has no
  // Fetch to fall back on, so a checkout with nothing to do leaves only the menu.
  if (!primary) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          testID="changes-actions-menu-trigger"
          style={menuTriggerStyle}
          hitSlop={HEADER_CONTROL_TOUCH_REACH}
          accessibilityRole="button"
          accessibilityLabel={t("workspace.git.actions.gitActions")}
        >
          <ThemedGitBranch size={ICON_SIZE.md} uniProps={mutedIconColorMapping} />
          <ThemedChevronDown size={ICON_SIZE.sm} uniProps={extraMutedIconColorMapping} />
        </DropdownMenuTrigger>
        <GitActionMenuContent actions={secondary} onSelect={runGitAction} />
      </DropdownMenu>
    );
  }

  return (
    <View style={styles.splitButton}>
      <PrimaryAction action={primary} onPress={runGitAction} />
      <DropdownMenu>
        <DropdownMenuTrigger
          testID="changes-primary-cta-caret"
          style={caretStyle}
          hitSlop={CARET_HIT_SLOP}
          accessibilityRole="button"
          accessibilityLabel={t("workspace.git.actions.moreOptions")}
        >
          <ThemedChevronDown size={ICON_SIZE.sm} uniProps={extraMutedIconColorMapping} />
        </DropdownMenuTrigger>
        <GitActionMenuContent actions={secondary} onSelect={runGitAction} />
      </DropdownMenu>
    </View>
  );
}

function PrimaryAction({
  action,
  onPress,
}: {
  action: GitAction;
  onPress: (action: GitAction) => void;
}) {
  const isPending = action.status === "pending";
  // A primary that cannot run stays pressable, so pressing it says why. A running one is busy
  // rather than unavailable, which its spinner says.
  const isDimmed = !isPending && (action.disabled || Boolean(action.unavailableMessage));
  const handlePress = useCallback(() => onPress(action), [action, onPress]);
  const accessibilityState = useMemo(
    () => ({ busy: isPending, disabled: action.disabled }),
    [action.disabled, isPending],
  );
  const contentStyle = useMemo(
    () => [styles.primaryContent, isDimmed ? styles.dimmed : null],
    [isDimmed],
  );
  return (
    <Pressable
      testID="changes-primary-cta"
      style={primaryStyle}
      hitSlop={PRIMARY_HIT_SLOP}
      onPress={handlePress}
      disabled={action.disabled}
      accessibilityRole="button"
      accessibilityLabel={action.label}
      accessibilityState={accessibilityState}
      aria-busy={isPending}
    >
      <View style={contentStyle}>
        <View style={styles.icon}>
          {isPending ? (
            <ThemedLoadingSpinner size={ICON_SIZE.sm} uniProps={spinnerMapping} />
          ) : (
            action.icon
          )}
        </View>
        <Text style={styles.primaryLabel} numberOfLines={1}>
          {action.buttonLabel ?? action.label}
        </Text>
      </View>
    </Pressable>
  );
}

const PRIMARY_HIT_SLOP = {
  top: HEADER_CONTROL_TOUCH_REACH,
  bottom: HEADER_CONTROL_TOUCH_REACH,
  left: 4,
};
const CARET_HIT_SLOP = {
  top: HEADER_CONTROL_TOUCH_REACH,
  bottom: HEADER_CONTROL_TOUCH_REACH,
  right: 8,
};

type TriggerState = PressableStateCallbackType & { hovered?: boolean; open?: boolean };

function isHighlighted({ hovered, pressed, open }: TriggerState): boolean {
  return Boolean(hovered) || pressed || Boolean(open);
}

function primaryStyle(state: TriggerState) {
  return [styles.primary, isHighlighted(state) ? styles.highlighted : null];
}

function caretStyle(state: TriggerState) {
  return [styles.caret, isHighlighted(state) ? styles.highlighted : null];
}

function menuTriggerStyle(state: TriggerState) {
  return [styles.menuTrigger, isHighlighted(state) ? styles.highlighted : null];
}

const styles = StyleSheet.create((theme) => ({
  splitButton: {
    height: HEADER_CONTROL_HEIGHT,
    minWidth: 0,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "stretch",
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    overflow: "hidden",
  },
  primary: {
    minWidth: 0,
    flexShrink: 1,
    justifyContent: "center",
    paddingHorizontal: bySizing({ touch: theme.spacing[3], pointer: theme.spacing[2] }),
    outlineOffset: FOCUS_RING_INSET,
  },
  primaryContent: {
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: bySizing({ touch: theme.spacing[2], pointer: theme.spacing[1.5] }),
  },
  primaryLabel: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.5,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.normal,
  },
  icon: {
    width: ICON_SIZE.md,
    height: ICON_SIZE.md,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  caret: {
    width: HEADER_CONTROL_HEIGHT,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    borderLeftWidth: theme.borderWidth[1],
    borderLeftColor: theme.colors.borderAccent,
    outlineOffset: FOCUS_RING_INSET,
  },
  menuTrigger: {
    height: HEADER_CONTROL_HEIGHT,
    paddingHorizontal: theme.spacing[2],
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
  },
  highlighted: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  dimmed: {
    opacity: 0.6,
  },
}));
