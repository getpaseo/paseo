import { useCallback, type ReactElement } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import ExternalLink from "lucide-react-native/icons/external-link";
import GitMerge from "lucide-react-native/icons/git-merge";
import TriangleAlert from "lucide-react-native/icons/triangle-alert";
import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import { FOCUS_RING_INSET } from "@/components/ui/icon-button-chrome";
import { extraMutedIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";
import {
  PaneContentToolbar,
  paneContentToolbarIconSize,
  paneContentToolbarTrailingStyle,
  ToolbarButton,
} from "@/components/ui/pane-content-toolbar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { CheckPresentationIcon } from "@/git/check-presentation.view";
import { getForgePresentation } from "@/git/forge";
import { openForgeUrl } from "@/git/open-forge-url";
import { PullRequestStateIcon } from "@/git/pull-request-state-icon";
import { useCheckoutPrStatusQuery } from "@/git/use-pr-status-query";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { readBranchPullRequest, type BranchPullRequest } from "./branch-pull-request";
import type { PullRequestStatus } from "./pull-request-status";

const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedGitMerge = withUnistyles(GitMerge);
const ThemedTriangleAlert = withUnistyles(TriangleAlert);
const dangerMapping = (theme: Theme) => ({ color: theme.colors.statusDanger });

const selectSavedPullRequest = ({ githubRuntime, forge }: WorkspaceDescriptor) => ({
  githubRuntime,
  forge,
});

/** The branch's pull request, which opens in Paseo, and beside it a way to its page on the web. */
export function PullRequestRow({
  serverId,
  workspaceId,
  cwd,
  compact,
  onOpen,
}: {
  serverId: string;
  workspaceId: string;
  cwd: string;
  compact: boolean;
  onOpen: () => void;
}) {
  const surface = useSidebarSurfaceStyles();
  const { status, resolvedForge, payloadError } = useCheckoutPrStatusQuery({ serverId, cwd });
  const saved = useWorkspaceFields(serverId, workspaceId, selectSavedPullRequest);
  const pullRequest = readBranchPullRequest({
    live: resolvedForge ? { status, forge: resolvedForge, error: payloadError } : null,
    saved,
  });
  if (!pullRequest) {
    return null;
  }
  return (
    <PaneContentToolbar
      style={[
        styles.row,
        inlineUnistylesStyle(paneContentToolbarTrailingStyle(compact, "glyph")),
        surface.base,
      ]}
      testID="changes-pull-request-row"
    >
      <PullRequestLink pullRequest={pullRequest} hoverStyle={surface.hover} onOpen={onOpen} />
      <ExternalPullRequestLink pullRequest={pullRequest} compact={compact} />
    </PaneContentToolbar>
  );
}

function PullRequestLink({
  pullRequest,
  hoverStyle,
  onOpen,
}: {
  pullRequest: BranchPullRequest;
  hoverStyle: ReturnType<typeof useSidebarSurfaceStyles>["hover"];
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const { state, status } = pullRequest;
  const presentation = getForgePresentation(pullRequest.forge);
  const name = t("workspace.git.pr.accessibility.pullRequest", {
    number: pullRequest.number,
    context: presentation.changeRequestContext,
  });
  // The green icon shows an open pull request, so only its accessible name spells that out.
  const stateLabel = t(`workspace.git.pr.states.${state}`);
  const statusLabel = status && describeStatus(status, t);
  const linkStyle = useCallback(
    ({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [
      styles.link,
      hovered || pressed ? hoverStyle : null,
    ],
    [hoverStyle],
  );
  return (
    <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        testID="changes-open-pull-request"
        accessibilityRole="button"
        accessibilityLabel={[name, stateLabel, statusLabel].filter(Boolean).join(", ")}
        onPress={onOpen}
        style={linkStyle}
      >
        <PullRequestStateIcon state={state} size={16} />
        <Text style={styles.number}>
          {presentation.numberPrefix}
          {pullRequest.number}
        </Text>
        {state === "open" ? null : <Text style={styles.state}>{stateLabel}</Text>}
        {status && statusLabel ? (
          <View style={styles.status}>
            {STATUS_ICONS[status]}
            <Text
              style={[styles.statusLabel, isProblem(status) ? styles.problem : null]}
              numberOfLines={1}
            >
              {statusLabel}
            </Text>
          </View>
        ) : null}
      </TooltipTrigger>
      <TooltipContent side="bottom" align="start">
        <Text style={styles.tooltipText}>{name}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function ExternalPullRequestLink({
  pullRequest,
  compact,
}: {
  pullRequest: BranchPullRequest;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const { url, forge } = pullRequest;
  const handlePress = useCallback(() => {
    void openForgeUrl(url);
  }, [url]);
  return (
    <ToolbarButton
      compact={compact}
      label={t("workspace.git.pr.actions.openOn", {
        brand: getForgePresentation(forge).brandLabel,
      })}
      onPress={handlePress}
      testID="changes-open-pull-request-external"
    >
      <ThemedExternalLink
        size={paneContentToolbarIconSize(compact)}
        uniProps={extraMutedIconColorMapping}
      />
    </ToolbarButton>
  );
}

const STATUS_ICONS: Record<PullRequestStatus, ReactElement> = {
  "merge-conflicts": <ThemedTriangleAlert size={12} uniProps={dangerMapping} />,
  "checks-failed": <CheckPresentationIcon presentation="failure" size={12} />,
  "changes-requested": <CheckPresentationIcon presentation="failure" size={12} />,
  "auto-merge": <ThemedGitMerge size={12} uniProps={mutedIconColorMapping} />,
  "checks-running": <CheckPresentationIcon presentation="pending" size={12} />,
  ready: <CheckPresentationIcon presentation="success" size={12} />,
  "checks-passed": <CheckPresentationIcon presentation="success" size={12} />,
};

function describeStatus(status: PullRequestStatus, t: TFunction): string {
  switch (status) {
    case "merge-conflicts":
      return t("workspace.git.pr.mergeConflicts.title");
    case "checks-failed":
      return t("workspace.git.pr.checksSummary.failedAccessible");
    case "changes-requested":
      return t("workspace.git.pr.activity.requestedChanges");
    case "auto-merge":
      return t("workspace.git.actions.autoMerge.enabled");
    case "checks-running":
      return t("workspace.git.pr.checksSummary.runningAccessible");
    case "ready":
      return t("workspace.git.pr.readyToMerge");
    case "checks-passed":
      return t("workspace.git.pr.checksSummary.passedAccessible");
  }
}

/** Only what stops the pull request from merging is red. */
function isProblem(status: PullRequestStatus): boolean {
  return (
    status === "merge-conflicts" || status === "checks-failed" || status === "changes-requested"
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
  },
  link: {
    alignSelf: "stretch",
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[2],
    outlineOffset: FOCUS_RING_INSET,
  },
  number: {
    flexShrink: 0,
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  state: {
    flexShrink: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  status: {
    minWidth: 0,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    marginLeft: theme.spacing[1],
  },
  statusLabel: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  problem: {
    color: theme.colors.statusDanger,
  },
  tooltipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.popoverForeground,
  },
}));
