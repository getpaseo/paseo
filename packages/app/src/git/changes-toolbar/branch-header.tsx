import { useCallback, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { BranchSwitcher } from "@/components/branch-switcher";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import { useRegisterAppShellToastChrome } from "@/components/toast-host";
import { bySizing } from "@/components/ui/control-geometry";
import { toolbarLabelTriggerStyle } from "@/components/ui/toolbar-label-trigger";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { GitActionsSplitButton } from "@/git/actions-split-button";
import type { GitAction, GitActions } from "@/git/policy";
import { useGitActionRunner, useGitActions } from "@/git/use-actions";
import type { CheckoutStatusPayload } from "@/git/use-status-query";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { readBranchStatus, readCheckedOutBranch, type BranchStatus } from "./branch-status";

type FailedFetch = Extract<BranchStatus, { kind: "fetch-failed" }>;

/** The branch is the title: its name, where it stands with its remote, and what to do next. */
export function BranchHeader({
  serverId,
  workspaceId,
  cwd,
  checkout,
  compact,
}: {
  serverId: string;
  workspaceId: string;
  cwd: string;
  checkout: Extract<CheckoutStatusPayload, { isGit: true }>;
  compact: boolean;
}) {
  const surface = useSidebarSurfaceStyles();
  const handleLayout = useToastsBelowHeader(compact);
  const { gitActions } = useGitActions({ serverId, cwd });
  return (
    <View
      style={[styles.header, surface.base]}
      testID="changes-repository-header"
      onLayout={handleLayout}
    >
      <View style={styles.identity}>
        <BranchSwitcher
          currentBranchName={readCheckedOutBranch(checkout)}
          headShortSha={checkout.headShortSha ?? null}
          serverId={serverId}
          workspaceId={workspaceId}
          workspaceDirectory={cwd}
          isGitCheckout
          testID="changes-branch-switcher"
        />
        <View style={styles.status} testID="changes-branch-status">
          <BranchStatusLine status={readBranchStatus(checkout)} gitActions={gitActions} />
        </View>
      </View>
      <View style={styles.actions}>
        <GitActionsSplitButton gitActions={gitActions} />
      </View>
    </View>
  );
}

/**
 * On a phone, messages appear where this header sits. They start below it, so the error of a
 * failed action never covers the button that tries it again.
 */
function useToastsBelowHeader(compact: boolean): (event: LayoutChangeEvent) => void {
  const onScreen = useRetainedPanelActive();
  const [height, setHeight] = useState(0);
  const chrome = useMemo(() => ({ topExtra: height, left: 0, right: 0 }), [height]);
  useRegisterAppShellToastChrome(compact && onScreen, chrome);
  return useCallback((event: LayoutChangeEvent) => setHeight(event.nativeEvent.layout.height), []);
}

function BranchStatusLine({
  status,
  gitActions,
}: {
  status: BranchStatus | null;
  gitActions: GitActions;
}) {
  const { t } = useTranslation();
  const running = findActionRunningFromMenu(gitActions);
  if (running) {
    return <StatusText>{running.pendingLabel}</StatusText>;
  }
  switch (status?.kind) {
    case undefined:
      return null;
    case "fetch-failed":
      return <FailedFetchButton failure={status} gitActions={gitActions} />;
    case "fetching":
      return <StatusText>{t("workspace.git.actions.fetch.pending")}</StatusText>;
    case "detached":
      return <StatusText>{t("workspace.git.branch.detached")}</StatusText>;
    case "unpublished":
      return <StatusText>{t("workspace.git.branch.notPublished")}</StatusText>;
    case "upstream-gone":
      return <StatusText>{t("workspace.git.branch.upstreamGone")}</StatusText>;
    case "up-to-date":
      return <StatusText>{t("workspace.git.branch.upToDate")}</StatusText>;
    case "diverged":
      return <StatusText>{describeDivergence(status)}</StatusText>;
  }
}

/** The button shows its own action running. One started from the menu has nowhere else to show. */
function findActionRunningFromMenu({ primary, secondary }: GitActions): GitAction | undefined {
  return secondary.find((action) => action.status === "pending" && action.id !== primary?.id);
}

function describeDivergence({ behind, ahead }: { behind: number; ahead: number }): string {
  return [behind > 0 ? `↓${behind}` : null, ahead > 0 ? `↑${ahead}` : null]
    .filter((count) => count !== null)
    .join(" ");
}

function StatusText({ children }: { children: string }) {
  return (
    <Text style={styles.statusText} numberOfLines={1}>
      {children}
    </Text>
  );
}

/** Pressing it fetches again, which recovers once the reader has signed in to the remote. */
function FailedFetchButton({
  failure,
  gitActions,
}: {
  failure: FailedFetch;
  gitActions: GitActions;
}) {
  const { t } = useTranslation();
  const runGitAction = useGitActionRunner();
  const fetchAction = gitActions.secondary.find((action) => action.id === "fetch");
  const handlePress = useCallback(() => {
    if (fetchAction) {
      runGitAction(fetchAction);
    }
  }, [fetchAction, runGitAction]);
  return (
    <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        testID="changes-retry-fetch"
        accessibilityRole="button"
        disabled={!fetchAction || fetchAction.disabled}
        hitSlop={RETRY_HIT_SLOP}
        onPress={handlePress}
        style={retryStyle}
      >
        <Text style={styles.warningText} numberOfLines={1}>
          {failure.reason === "sign-in"
            ? t("workspace.git.branch.signInFailed")
            : t("workspace.git.branch.fetchFailed")}
        </Text>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="start">
        <FailedFetchDetail failure={failure} />
      </TooltipContent>
    </Tooltip>
  );
}

function FailedFetchDetail({ failure }: { failure: FailedFetch }) {
  const { t } = useTranslation();
  const fetchedAgo = useTimeAgo(failure.lastFetchedAt ? new Date(failure.lastFetchedAt) : null);
  return (
    <>
      {failure.error ? (
        <Text style={styles.tooltipText} numberOfLines={4}>
          {failure.error}
        </Text>
      ) : null}
      {fetchedAgo ? (
        <Text style={styles.tooltipDetail}>
          {t("workspace.git.branch.lastFetched", { time: fetchedAgo })}
        </Text>
      ) : null}
    </>
  );
}

const RETRY_HIT_SLOP = { top: 4, bottom: 12, left: 8, right: 8 };

function retryStyle(state: Parameters<typeof toolbarLabelTriggerStyle>[0]) {
  return [toolbarLabelTriggerStyle(state), styles.retry];
}

const styles = StyleSheet.create((theme) => ({
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingVertical: bySizing({ touch: theme.spacing[3], pointer: theme.spacing[2] }),
    paddingHorizontal: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  identity: {
    flex: 1,
    minWidth: 0,
    alignItems: "flex-start",
    gap: theme.spacing[0.5],
  },
  // The line keeps its height with nothing to say, so the header never moves the rows below it.
  status: {
    height: 16,
    maxWidth: "100%",
    justifyContent: "center",
  },
  statusText: {
    paddingHorizontal: theme.spacing[1],
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  retry: {
    paddingVertical: 0,
  },
  warningText: {
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
    color: theme.colors.statusWarning,
  },
  // A long action gives way before the branch it acts on.
  actions: {
    flexShrink: 1,
    maxWidth: "60%",
  },
  tooltipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.popoverForeground,
  },
  tooltipDetail: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
