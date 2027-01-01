import { useCallback, useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import ExternalLink from "lucide-react-native/icons/external-link";
import GitMerge from "lucide-react-native/icons/git-merge";
import TriangleAlert from "lucide-react-native/icons/triangle-alert";
import { HEADER_CONTROL_TOUCH_REACH } from "@/components/ui/control-geometry";
import { extraMutedIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";
import { paneContentToolbarIconSize, ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { ToolbarLabelTrigger } from "@/components/ui/toolbar-label-trigger";
import { CheckPresentationIcon } from "@/git/check-presentation.view";
import { useClientForgeHost } from "@/git/client-forge-registry";
import { getForgePresentation, type ForgePresentation } from "@/git/forge";
import { openForgeUrl } from "@/git/open-forge-url";
import { PullRequestStateIcon } from "@/git/pull-request-state-icon";
import { useCheckoutPrStatusQuery } from "@/git/use-pr-status-query";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { readBranchPullRequest, type BranchPullRequest } from "./branch-pull-request";
import type { PullRequestStatus } from "./pull-request-status";
import { ChangesToolbarRow } from "./toolbar-row";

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
  const { status, resolvedForge, payloadError } = useCheckoutPrStatusQuery({ serverId, cwd });
  const saved = useWorkspaceFields(serverId, workspaceId, selectSavedPullRequest);
  const clientForgeHost = useClientForgeHost(serverId);
  const pullRequest = readBranchPullRequest({
    clientForgeHost,
    live: resolvedForge ? { status, forge: resolvedForge, error: payloadError } : null,
    saved,
  });
  if (!pullRequest) {
    return null;
  }
  return (
    <PullRequestTargets
      presentation={getForgePresentation(pullRequest.forge, clientForgeHost)}
      pullRequest={pullRequest}
      compact={compact}
      onOpen={onOpen}
    />
  );
}

/** The two places a pull request opens: its tab in Paseo, and its page on the web. */
function PullRequestTargets({
  pullRequest,
  presentation,
  compact,
  onOpen,
}: {
  pullRequest: BranchPullRequest;
  presentation: ForgePresentation;
  compact: boolean;
  onOpen: () => void;
}) {
  const { url } = pullRequest;
  const { brandLabel } = presentation;
  const externalLink = useMemo(
    () => <ExternalPullRequestLink url={url} brandLabel={brandLabel} compact={compact} />,
    [url, brandLabel, compact],
  );
  return (
    <ChangesToolbarRow
      compact={compact}
      testID="changes-pull-request-row"
      trailing="glyph"
      yields="leading"
      controls={externalLink}
    >
      <PullRequestLink presentation={presentation} pullRequest={pullRequest} onOpen={onOpen} />
    </ChangesToolbarRow>
  );
}

function PullRequestLink({
  pullRequest,
  presentation,
  onOpen,
}: {
  pullRequest: BranchPullRequest;
  presentation: ForgePresentation;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const { state, status } = pullRequest;
  const name = t("workspace.git.pr.accessibility.pullRequest", {
    number: pullRequest.number,
    context: presentation.changeRequestContext,
  });
  // The green icon shows an open pull request, so only its accessible name spells that out.
  const stateLabel = t(`workspace.git.pr.states.${state}`);
  const statusLabel = status && describeStatus(status, t);
  return (
    <ToolbarLabelTrigger
      testID="changes-open-pull-request"
      accessibilityRole="button"
      accessibilityLabel={[name, stateLabel, statusLabel].filter(Boolean).join(", ")}
      hitSlop={LINK_HIT_SLOP}
      onPress={onOpen}
      style={styles.link}
    >
      <PullRequestStateIcon state={state} size={ICON_SIZE.md} />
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
    </ToolbarLabelTrigger>
  );
}

function ExternalPullRequestLink({
  url,
  brandLabel,
  compact,
}: {
  url: string;
  brandLabel: string;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    void openForgeUrl(url);
  }, [url]);
  return (
    <ToolbarButton
      compact={compact}
      label={t("workspace.git.pr.actions.openOn", {
        brand: brandLabel,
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

/** Beside `fontSize.sm` text, like every glyph in a line of metadata. */
const STATUS_ICON_SIZE = ICON_SIZE.xs;

const STATUS_ICONS: Record<PullRequestStatus, ReactElement> = {
  "merge-conflicts": <ThemedTriangleAlert size={STATUS_ICON_SIZE} uniProps={dangerMapping} />,
  "checks-failed": <CheckPresentationIcon presentation="failure" size={STATUS_ICON_SIZE} />,
  "changes-requested": <CheckPresentationIcon presentation="failure" size={STATUS_ICON_SIZE} />,
  "auto-merge": <ThemedGitMerge size={STATUS_ICON_SIZE} uniProps={mutedIconColorMapping} />,
  "checks-running": <CheckPresentationIcon presentation="pending" size={STATUS_ICON_SIZE} />,
  ready: <CheckPresentationIcon presentation="success" size={STATUS_ICON_SIZE} />,
  "checks-passed": <CheckPresentationIcon presentation="success" size={STATUS_ICON_SIZE} />,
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

// On a phone the link is shorter than its row. A finger gets the whole row's height.
const LINK_HIT_SLOP = { top: HEADER_CONTROL_TOUCH_REACH, bottom: HEADER_CONTROL_TOUCH_REACH };

const styles = StyleSheet.create((theme) => ({
  link: {
    gap: theme.spacing[2],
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
}));
