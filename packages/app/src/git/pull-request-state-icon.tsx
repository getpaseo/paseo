import GitMerge from "lucide-react-native/icons/git-merge";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import GitPullRequestClosed from "lucide-react-native/icons/git-pull-request-closed";
import GitPullRequestDraft from "lucide-react-native/icons/git-pull-request-draft";
import { withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import type { PrHint } from "@/git/pr-hint";

const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedGitMerge = withUnistyles(GitMerge);
const ThemedGitPullRequestClosed = withUnistyles(GitPullRequestClosed);
const ThemedGitPullRequestDraft = withUnistyles(GitPullRequestDraft);

const successMapping = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const mergedMapping = (theme: Theme) => ({ color: theme.colors.statusMerged });
const dangerMapping = (theme: Theme) => ({ color: theme.colors.statusDanger });
const mutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const PRESENTATION = {
  open: { Icon: ThemedGitPullRequest, color: successMapping },
  draft: { Icon: ThemedGitPullRequestDraft, color: mutedMapping },
  merged: { Icon: ThemedGitMerge, color: mergedMapping },
  closed: { Icon: ThemedGitPullRequestClosed, color: dangerMapping },
} as const;

/** The canonical state glyph and color shared by every pull-request badge. */
export function PullRequestStateIcon({
  state,
  size,
  strokeWidth,
}: {
  state: PrHint["state"];
  size: number;
  strokeWidth?: number;
}) {
  const { Icon, color } = PRESENTATION[state];
  return <Icon size={size} strokeWidth={strokeWidth} uniProps={color} />;
}
