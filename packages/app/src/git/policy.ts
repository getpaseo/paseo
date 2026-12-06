import type { ReactElement } from "react";

import type { ActionStatus } from "@/components/ui/dropdown-menu";
import { i18n } from "@/i18n/i18next";
import type {
  CheckoutPrMergeMethod,
  CheckoutStatusResponse,
  PullRequestMergeable,
} from "@getpaseo/protocol/messages";

import type { MergeCapability } from "./merge-capability";

export type GitActionId =
  | "commit"
  | "pull"
  | "push"
  | "pull-and-push"
  | "pr"
  | "commit-and-create-pr"
  | "merge-pr-squash"
  | "merge-pr-merge"
  | "merge-pr-rebase"
  | "enable-pr-auto-merge-squash"
  | "enable-pr-auto-merge-merge"
  | "enable-pr-auto-merge-rebase"
  | "disable-pr-auto-merge"
  | "merge-branch"
  | "merge-from-base"
  | "archive-workspace";

export interface GitAction {
  id: GitActionId;
  label: string;
  pendingLabel: string;
  successLabel: string;
  disabled: boolean;
  status: ActionStatus;
  unavailableMessage?: string;
  icon?: ReactElement;
  /** When true, a menu separator should be rendered before this item. */
  startsGroup: boolean;
  handler: () => void;
}

export interface GitActions {
  primary: GitAction | null;
  secondary: GitAction[];
  menu: GitAction[];
}

interface GitActionRuntimeState {
  disabled: boolean;
  status: ActionStatus;
  icon?: ReactElement;
  handler: () => void;
}

type CheckoutStatusPayload = CheckoutStatusResponse["payload"];

export interface BaseBranchRelation {
  /** The checkout is on its base branch, so it has no feature to merge, update, or open a PR for. */
  isOnBaseBranch: boolean;
  /** Merge can go into the local branch the base stands for. */
  canMergeLocally: boolean;
}

/** `baseRef` is the exact base ref (`baseRefExact`) once the status cache has normalized it. */
export function readBaseBranchRelation(
  status: Pick<CheckoutStatusPayload, "currentBranch" | "baseRef" | "baseRefBranch">,
): BaseBranchRelation {
  const { currentBranch, baseRefBranch } = status;
  if (baseRefBranch === undefined) {
    return readLegacyBaseBranchRelation(currentBranch, status.baseRef);
  }
  if (!currentBranch || !baseRefBranch) return { isOnBaseBranch: false, canMergeLocally: false };
  return {
    isOnBaseBranch: baseRefBranch.isCurrent,
    // The daemon merges into a local branch it infers only from a local base or origin's branch.
    canMergeLocally:
      (baseRefBranch.remote === null || baseRefBranch.remote === "origin") &&
      baseRefBranch.branch !== currentBranch,
  };
}

// COMPAT(checkoutBaseRefBranch): added in v0.19.2, remove after 2027-06-05 once the daemon floor
// reports baseRefBranch. Older daemons send only the base ref, so its branch is read from the
// ref's spelling and a remote is assumed to be origin.
function readLegacyBaseBranchRelation(
  currentBranch: string | null,
  baseRef: string | null,
): BaseBranchRelation {
  if (!currentBranch || !baseRef) return { isOnBaseBranch: false, canMergeLocally: false };
  return {
    isOnBaseBranch: isLegacyCurrentBranchBase(currentBranch, baseRef),
    canMergeLocally: canMergeIntoLegacyLocalBase(currentBranch, baseRef),
  };
}

function isLegacyCurrentBranchBase(currentBranch: string, baseRef: string): boolean {
  if (baseRef.startsWith("refs/heads/")) return baseRef === `refs/heads/${currentBranch}`;
  if (baseRef.startsWith("refs/")) return false;
  // Older hosts send a display name, which cannot distinguish a local ref from its remote.
  return currentBranch === baseRef.replace(/^origin\//, "");
}

function canMergeIntoLegacyLocalBase(currentBranch: string, baseRef: string): boolean {
  if (baseRef.startsWith("refs/remotes/") && !baseRef.startsWith("refs/remotes/origin/")) {
    return false;
  }
  const localTarget = baseRef.replace(/^(?:refs\/heads\/|refs\/remotes\/origin\/|origin\/)/, "");
  return currentBranch !== localTarget;
}

export type GitUpstreamState = NonNullable<CheckoutStatusPayload["upstreamState"]>;

export function readUpstreamState(
  status: Pick<CheckoutStatusPayload, "upstreamState" | "aheadOfOrigin" | "isPaseoOwnedWorktree">,
): GitUpstreamState {
  if (status.upstreamState !== undefined) {
    return status.upstreamState;
  }
  // COMPAT(checkoutUpstreamState): added in v0.17.4, remove after 2027-05-23 once the daemon
  // floor reports upstreamState. Older daemons send a null upstream for both a never-pushed and
  // a deleted remote branch. Only a Paseo worktree's null was trusted as never pushed.
  if (status.aheadOfOrigin !== null) {
    return "tracked";
  }
  return status.isPaseoOwnedWorktree ? "none" : "unknown";
}

export interface SyncRemotes {
  /** Pull has a remote to fetch the branch from. Not limited to origin. */
  hasPullRemote: boolean;
  /** Push has a remote to send the branch to. Not limited to origin. */
  hasPushRemote: boolean;
}

export function readSyncRemotes(
  status: Pick<
    CheckoutStatusPayload,
    | "pullRemote"
    | "pushRemote"
    | "hasRemote"
    | "firstPushRemote"
    | "upstreamState"
    | "aheadOfOrigin"
    | "isPaseoOwnedWorktree"
  >,
): SyncRemotes {
  if (status.pullRemote !== undefined && status.pushRemote !== undefined) {
    return { hasPullRemote: status.pullRemote !== null, hasPushRemote: status.pushRemote !== null };
  }
  // COMPAT(checkoutSyncRemotes): added in v0.17.5, remove after 2027-05-24 once the daemon floor
  // reports pullRemote and pushRemote. Older daemons pull and push only in checkouts that have
  // origin. They make a first push from a Paseo worktree, and from a regular checkout only where
  // they report firstPushRemote.
  const isFirstPush = readUpstreamState(status) === "none";
  const canFirstPush = status.isPaseoOwnedWorktree || (status.firstPushRemote ?? null) !== null;
  return {
    hasPullRemote: status.hasRemote,
    hasPushRemote: status.hasRemote && (!isFirstPush || canFirstPush),
  };
}

export interface BuildGitActionsInput extends SyncRemotes {
  isGit: boolean;
  githubFeaturesEnabled: boolean;
  /** Forge brand label (e.g. "GitHub", "GitLab") for forge-neutral unavailable copy. */
  forgeBrandLabel: string;
  /** Short change-request noun label (e.g. "PR", "MR") for forge-neutral unavailable copy. */
  forgeChangeRequestNoun: string;
  githubAutoMergeActionsEnabled: boolean;
  hasPullRequest: boolean;
  pullRequestUrl: string | null;
  pullRequestState: "open" | "closed" | null;
  pullRequestIsDraft: boolean;
  pullRequestIsMerged: boolean;
  pullRequestMergeable: PullRequestMergeable;
  mergeCapability: MergeCapability | null;
  upstream: GitUpstreamState;
  isPaseoOwnedWorktree: boolean;
  isOnBaseBranch: boolean;
  canMergeLocally: boolean;
  hasUncommittedChanges: boolean;
  baseRefAvailable: boolean;
  baseRefLabel: string;
  aheadCount: number;
  behindBaseCount: number;
  aheadOfOrigin: number | null;
  behindOfOrigin: number | null;
  shouldPromoteArchive: boolean;
  shipDefault: "merge" | "pr";
  runtime: Record<GitActionId, GitActionRuntimeState>;
}

type PullRequestActionId = Extract<
  GitActionId,
  | "pr"
  | "merge-pr-squash"
  | "merge-pr-merge"
  | "merge-pr-rebase"
  | "enable-pr-auto-merge-squash"
  | "enable-pr-auto-merge-merge"
  | "enable-pr-auto-merge-rebase"
  | "disable-pr-auto-merge"
>;
type PullRequestDirectMergeActionId = Extract<
  GitActionId,
  "merge-pr-squash" | "merge-pr-merge" | "merge-pr-rebase"
>;
type PullRequestAutoMergeEnableActionId = Extract<
  GitActionId,
  "enable-pr-auto-merge-squash" | "enable-pr-auto-merge-merge" | "enable-pr-auto-merge-rebase"
>;
type PullRequestActionRole = "status" | "direct" | "auto";

interface PullRequestActionModel {
  readonly id: PullRequestActionId;
  readonly role: PullRequestActionRole;
  readonly build: (input: BuildGitActionsInput) => GitAction;
}

interface PullRequestDirectMergeActionModel {
  readonly id: PullRequestDirectMergeActionId;
  readonly role: "direct";
  readonly method: CheckoutPrMergeMethod;
  readonly startsGroup: boolean;
}

interface PullRequestAutoMergeEnableActionModel {
  readonly id: PullRequestAutoMergeEnableActionId;
  readonly role: "auto";
  readonly method: CheckoutPrMergeMethod;
  readonly startsGroup: boolean;
}

const PULL_REQUEST_DIRECT_MERGE_ACTION_MODELS = [
  {
    id: "merge-pr-squash",
    role: "direct",
    method: "squash",
    startsGroup: true,
  },
  {
    id: "merge-pr-merge",
    role: "direct",
    method: "merge",
    startsGroup: false,
  },
  {
    id: "merge-pr-rebase",
    role: "direct",
    method: "rebase",
    startsGroup: false,
  },
] as const satisfies readonly PullRequestDirectMergeActionModel[];

const PULL_REQUEST_AUTO_MERGE_ENABLE_ACTION_MODELS = [
  {
    id: "enable-pr-auto-merge-squash",
    role: "auto",
    method: "squash",
    startsGroup: true,
  },
  {
    id: "enable-pr-auto-merge-merge",
    role: "auto",
    method: "merge",
    startsGroup: false,
  },
  {
    id: "enable-pr-auto-merge-rebase",
    role: "auto",
    method: "rebase",
    startsGroup: false,
  },
] as const satisfies readonly PullRequestAutoMergeEnableActionModel[];

const PULL_REQUEST_ACTION_MODELS: readonly PullRequestActionModel[] = [
  { id: "pr", role: "status", build: buildPrAction },
  ...PULL_REQUEST_DIRECT_MERGE_ACTION_MODELS.map((model) => ({
    ...model,
    build: (input: BuildGitActionsInput) => buildDirectPullRequestMergeAction(input, model),
  })),
  ...PULL_REQUEST_AUTO_MERGE_ENABLE_ACTION_MODELS.map((model) => ({
    ...model,
    build: (input: BuildGitActionsInput) => buildEnablePullRequestAutoMergeAction(input, model),
  })),
  {
    id: "disable-pr-auto-merge",
    role: "auto",
    build: buildDisablePullRequestAutoMergeAction,
  },
];

const REMOTE_ACTION_IDS: GitActionId[] = ["pull", "push", "pull-and-push"];

export function narrowPullRequestState(state: string | null | undefined): "open" | "closed" | null {
  if (state === "open") return "open";
  if (state === "closed") return "closed";
  return null;
}

export function buildGitActions(input: BuildGitActionsInput): GitActions {
  if (!input.isGit) {
    return { primary: null, secondary: [], menu: [] };
  }

  const allActions = new Map<GitActionId, GitAction>();

  allActions.set("commit", {
    id: "commit",
    label: i18n.t("workspace.git.actions.commit.label"),
    pendingLabel: i18n.t("workspace.git.actions.commit.pending"),
    successLabel: i18n.t("workspace.git.actions.commit.success"),
    disabled: input.runtime.commit.disabled,
    status: input.runtime.commit.status,
    icon: input.runtime.commit.icon,
    startsGroup: false,
    handler: input.runtime.commit.handler,
  });

  allActions.set("pull", {
    id: "pull",
    label: i18n.t("workspace.git.actions.pull.label"),
    pendingLabel: i18n.t("workspace.git.actions.pull.pending"),
    successLabel: i18n.t("workspace.git.actions.pull.success"),
    disabled: input.runtime.pull.disabled,
    status: input.runtime.pull.status,
    unavailableMessage: input.runtime.pull.disabled ? undefined : getPullUnavailableMessage(input),
    icon: input.runtime.pull.icon,
    startsGroup: false,
    handler: input.runtime.pull.handler,
  });

  allActions.set("push", {
    id: "push",
    label: i18n.t("workspace.git.actions.push.label"),
    pendingLabel: i18n.t("workspace.git.actions.push.pending"),
    successLabel: i18n.t("workspace.git.actions.push.success"),
    disabled: input.runtime.push.disabled,
    status: input.runtime.push.status,
    unavailableMessage: input.runtime.push.disabled ? undefined : getPushUnavailableMessage(input),
    icon: input.runtime.push.icon,
    startsGroup: false,
    handler: input.runtime.push.handler,
  });

  allActions.set("pull-and-push", {
    id: "pull-and-push",
    label: i18n.t("workspace.git.actions.pullAndPush.label"),
    pendingLabel: i18n.t("workspace.git.actions.pullAndPush.pending"),
    successLabel: i18n.t("workspace.git.actions.pullAndPush.success"),
    disabled: input.runtime["pull-and-push"].disabled,
    status: input.runtime["pull-and-push"].status,
    unavailableMessage: input.runtime["pull-and-push"].disabled
      ? undefined
      : getPullAndPushUnavailableMessage(input),
    icon: input.runtime["pull-and-push"].icon,
    startsGroup: false,
    handler: input.runtime["pull-and-push"].handler,
  });

  for (const model of PULL_REQUEST_ACTION_MODELS) {
    allActions.set(model.id, model.build(input));
  }

  allActions.set("commit-and-create-pr", {
    id: "commit-and-create-pr",
    label: i18n.t("workspace.git.actions.commitAndCreatePr.label"),
    pendingLabel: i18n.t("workspace.git.actions.commitAndCreatePr.pending"),
    successLabel: i18n.t("workspace.git.actions.commitAndCreatePr.success"),
    disabled: input.runtime["commit-and-create-pr"].disabled,
    status: input.runtime["commit-and-create-pr"].status,
    icon: input.runtime["commit-and-create-pr"].icon,
    startsGroup: false,
    handler: input.runtime["commit-and-create-pr"].handler,
  });

  allActions.set("merge-branch", {
    id: "merge-branch",
    label: i18n.t("workspace.git.actions.mergeBranch.label"),
    pendingLabel: i18n.t("workspace.git.actions.mergeBranch.pending"),
    successLabel: i18n.t("workspace.git.actions.mergeBranch.success"),
    disabled: input.runtime["merge-branch"].disabled,
    status: input.runtime["merge-branch"].status,
    unavailableMessage: input.runtime["merge-branch"].disabled
      ? undefined
      : getMergeBranchUnavailableMessage(input),
    icon: input.runtime["merge-branch"].icon,
    startsGroup: false,
    handler: input.runtime["merge-branch"].handler,
  });

  allActions.set("merge-from-base", {
    id: "merge-from-base",
    label: i18n.t("workspace.git.actions.mergeFromBase.label", { baseRef: input.baseRefLabel }),
    pendingLabel: i18n.t("workspace.git.actions.mergeFromBase.pending"),
    successLabel: i18n.t("workspace.git.actions.mergeFromBase.success"),
    disabled: input.runtime["merge-from-base"].disabled,
    status: input.runtime["merge-from-base"].status,
    unavailableMessage: input.runtime["merge-from-base"].disabled
      ? undefined
      : getMergeFromBaseUnavailableMessage(input),
    icon: input.runtime["merge-from-base"].icon,
    startsGroup: true,
    handler: input.runtime["merge-from-base"].handler,
  });

  allActions.set("archive-workspace", {
    id: "archive-workspace",
    label: i18n.t("workspace.git.actions.archive.label"),
    pendingLabel: i18n.t("workspace.git.actions.archive.pending"),
    successLabel: i18n.t("workspace.git.actions.archive.success"),
    disabled: input.runtime["archive-workspace"].disabled,
    status: input.runtime["archive-workspace"].status,
    icon: input.runtime["archive-workspace"].icon,
    startsGroup: true,
    handler: input.runtime["archive-workspace"].handler,
  });

  const primaryActionId = getPrimaryActionId(input);
  const primary = primaryActionId ? (allActions.get(primaryActionId) ?? null) : null;

  const secondaryIds = [...REMOTE_ACTION_IDS];
  if (!input.isOnBaseBranch) {
    secondaryIds.push(...getFeatureActionIds(input));
  }
  secondaryIds.push("archive-workspace");

  return {
    primary,
    secondary: secondaryIds
      .filter((id) => id !== "archive-workspace" || primaryActionId !== "archive-workspace")
      .map((id) => allActions.get(id)!),
    menu: [],
  };
}

/**
 * The actions a flattened list shows after the primary. `secondary` keeps the actions the policy
 * can promote to `primary`, and the translator rebuilds those objects, so a flattening consumer
 * has to drop the promoted one by id or it renders it twice.
 */
export function actionsWithoutPrimary(gitActions: GitActions): GitAction[] {
  const primaryActionId = gitActions.primary?.id;
  return [...gitActions.secondary, ...gitActions.menu].filter(
    (action) => action.id !== primaryActionId,
  );
}

function getPrimaryActionId(input: BuildGitActionsInput): GitActionId | null {
  if (input.shouldPromoteArchive) {
    return "archive-workspace";
  }
  if (input.hasUncommittedChanges) {
    return "commit";
  }
  if (canPull(input)) {
    return "pull";
  }
  if (canPush(input)) {
    return "push";
  }
  if (canMergePr(input)) {
    return getDefaultDirectPullRequestMergeActionId(input);
  }
  if (canEnablePrAutoMerge(input)) {
    return getDefaultEnablePullRequestAutoMergeActionId(input);
  }
  if (hasEnabledPrAutoMerge(input)) {
    return "pr";
  }
  if (input.shipDefault === "pr" && canUsePullRequestActionAsShipDefault(input)) {
    return "pr";
  }
  if (!input.isOnBaseBranch && input.canMergeLocally && input.aheadCount > 0) {
    return "merge-branch";
  }
  if (!input.isOnBaseBranch && canMergeFromBase(input)) {
    return "merge-from-base";
  }
  if (input.githubFeaturesEnabled && input.hasPullRequest && input.pullRequestUrl) {
    return "pr";
  }

  // Only Paseo-owned worktrees get Archive as a fallback primary action.
  // Regular Git checkouts should not show the destructive archive CTA by default.
  if (input.isPaseoOwnedWorktree) {
    return "archive-workspace";
  }

  return null;
}

function getPullRequestActionIds(filter: {
  roles: readonly PullRequestActionRole[];
  input: BuildGitActionsInput;
}): PullRequestActionId[] {
  return PULL_REQUEST_ACTION_MODELS.filter((model) => filter.roles.includes(model.role))
    .filter((model) => shouldShowPullRequestAction(filter.input, model.id))
    .map((model) => model.id);
}

function getFeatureActionIds(input: BuildGitActionsInput): GitActionId[] {
  return [
    "merge-from-base",
    ...(input.canMergeLocally ? (["merge-branch"] as const) : []),
    ...getPullRequestActionIds({ roles: ["status", "direct", "auto"], input }),
    ...(canCommitAndCreatePr(input) ? (["commit-and-create-pr"] as const) : []),
  ];
}

function canCommitAndCreatePr(input: BuildGitActionsInput): boolean {
  if (input.runtime["commit-and-create-pr"].status === "pending") {
    return true;
  }
  return (
    input.githubFeaturesEnabled &&
    input.hasRemote &&
    input.baseRefAvailable &&
    input.hasUncommittedChanges &&
    !input.hasPullRequest
  );
}

function getDefaultDirectPullRequestMergeActionId(
  input: BuildGitActionsInput,
): PullRequestDirectMergeActionId {
  return (
    getPreferredDirectPullRequestMergeActionModel(input)?.id ??
    PULL_REQUEST_DIRECT_MERGE_ACTION_MODELS[0].id
  );
}

function getDefaultEnablePullRequestAutoMergeActionId(
  input: BuildGitActionsInput,
): PullRequestAutoMergeEnableActionId {
  return (
    getPreferredEnablePullRequestAutoMergeActionModel(input)?.id ??
    PULL_REQUEST_AUTO_MERGE_ENABLE_ACTION_MODELS[0].id
  );
}

function buildPrAction(input: BuildGitActionsInput): GitAction {
  if (input.hasPullRequest && input.pullRequestUrl) {
    return {
      id: "pr",
      label: i18n.t("workspace.git.actions.viewPr"),
      pendingLabel: i18n.t("workspace.git.actions.viewPr"),
      successLabel: i18n.t("workspace.git.actions.viewPr"),
      disabled: input.runtime.pr.disabled,
      status: input.runtime.pr.status,
      unavailableMessage:
        input.runtime.pr.disabled || input.githubFeaturesEnabled
          ? undefined
          : i18n.t("workspace.git.actions.unavailable.viewPrNoForge", {
              brand: input.forgeBrandLabel,
              noun: input.forgeChangeRequestNoun,
            }),
      icon: input.runtime.pr.icon,
      startsGroup: false,
      handler: input.runtime.pr.handler,
    };
  }

  return {
    id: "pr",
    label: i18n.t("workspace.git.actions.createPr.label"),
    pendingLabel: i18n.t("workspace.git.actions.createPr.pending"),
    successLabel: i18n.t("workspace.git.actions.createPr.success"),
    disabled: input.runtime.pr.disabled,
    status: input.runtime.pr.status,
    unavailableMessage: input.runtime.pr.disabled
      ? undefined
      : getCreatePrUnavailableMessage(input),
    icon: input.runtime.pr.icon,
    startsGroup: false,
    handler: input.runtime.pr.handler,
  };
}

function buildDirectPullRequestMergeAction(
  input: BuildGitActionsInput,
  model: PullRequestDirectMergeActionModel,
): GitAction {
  const runtime = input.runtime[model.id];
  const unavailableMessage = getMergePrUnavailableMessage(input);
  return {
    id: model.id,
    label: getDirectPullRequestMergeActionLabel(model.id),
    pendingLabel: i18n.t("workspace.git.actions.mergePr.pending"),
    successLabel: i18n.t("workspace.git.actions.mergePr.success"),
    disabled: runtime.disabled || shouldDisableMergePrAction(input),
    status: runtime.status,
    unavailableMessage: runtime.disabled ? undefined : unavailableMessage,
    icon: runtime.icon,
    startsGroup: model.startsGroup,
    handler: runtime.handler,
  };
}

function buildEnablePullRequestAutoMergeAction(
  input: BuildGitActionsInput,
  model: PullRequestAutoMergeEnableActionModel,
): GitAction {
  const runtime = input.runtime[model.id];
  return {
    id: model.id,
    label: getEnablePullRequestAutoMergeActionLabel(model.id),
    pendingLabel: i18n.t("workspace.git.actions.autoMerge.enabling"),
    successLabel: i18n.t("workspace.git.actions.autoMerge.enabled"),
    disabled: runtime.disabled,
    status: runtime.status,
    icon: runtime.icon,
    startsGroup: model.startsGroup,
    handler: runtime.handler,
  };
}

function buildDisablePullRequestAutoMergeAction(input: BuildGitActionsInput): GitAction {
  const runtime = input.runtime["disable-pr-auto-merge"];
  const unavailableMessage =
    input.mergeCapability?.canDisableAutoMerge === true
      ? undefined
      : i18n.t("workspace.git.actions.unavailable.autoMergeCannotDisable");
  return {
    id: "disable-pr-auto-merge",
    label: i18n.t("workspace.git.actions.autoMerge.enabled"),
    pendingLabel: i18n.t("workspace.git.actions.autoMerge.disabling"),
    successLabel: i18n.t("workspace.git.actions.autoMerge.disabled"),
    disabled: runtime.disabled || input.mergeCapability?.canDisableAutoMerge !== true,
    status: runtime.status,
    unavailableMessage: runtime.disabled ? undefined : unavailableMessage,
    icon: runtime.icon,
    startsGroup: true,
    handler: runtime.handler,
  };
}

function getDirectPullRequestMergeActionLabel(id: PullRequestDirectMergeActionId): string {
  switch (id) {
    case "merge-pr-squash":
      return i18n.t("workspace.git.actions.mergePr.squash");
    case "merge-pr-merge":
      return i18n.t("workspace.git.actions.mergePr.merge");
    case "merge-pr-rebase":
      return i18n.t("workspace.git.actions.mergePr.rebase");
  }
}

function getEnablePullRequestAutoMergeActionLabel(id: PullRequestAutoMergeEnableActionId): string {
  switch (id) {
    case "enable-pr-auto-merge-squash":
      return i18n.t("workspace.git.actions.autoMerge.enableSquash");
    case "enable-pr-auto-merge-merge":
      return i18n.t("workspace.git.actions.autoMerge.enableMerge");
    case "enable-pr-auto-merge-rebase":
      return i18n.t("workspace.git.actions.autoMerge.enableRebase");
  }
}

function canPull(input: BuildGitActionsInput): boolean {
  return input.hasPullRemote && !input.hasUncommittedChanges && (input.behindOfOrigin ?? 0) > 0;
}

function canPush(input: BuildGitActionsInput): boolean {
  return input.hasPushRemote && hasPushableCommits(input) && (input.behindOfOrigin ?? 0) === 0;
}

function hasPushableCommits(input: BuildGitActionsInput): boolean {
  switch (input.upstream) {
    case "tracked":
      return (input.aheadOfOrigin ?? 0) > 0;
    case "none":
      // A first push, which sets the upstream. The commits to send are the ones ahead of the base.
      return input.aheadCount > 0;
    case "gone":
    case "unknown":
      // The branch has an upstream that is deleted or unreadable, so nothing counts the commits
      // left to send. Paseo worktrees publish whenever the branch is ahead of its base, for
      // example after a merged PR. Regular checkouts do not: Push would re-create a branch that
      // was deleted.
      return input.isPaseoOwnedWorktree && input.aheadCount > 0;
  }
}

function canMergeFromBase(input: BuildGitActionsInput): boolean {
  return (
    !input.isOnBaseBranch &&
    input.baseRefAvailable &&
    !input.hasUncommittedChanges &&
    input.behindBaseCount > 0
  );
}

function canUsePullRequestActionAsShipDefault(input: BuildGitActionsInput): boolean {
  if (input.isOnBaseBranch || !input.githubFeaturesEnabled) {
    return false;
  }
  if (input.hasPullRequest) {
    return input.pullRequestUrl !== null;
  }
  return input.aheadCount > 0;
}

function canMergePr(input: BuildGitActionsInput): boolean {
  const capability = input.mergeCapability;
  const canMergeFromPullRequestStatus =
    input.githubFeaturesEnabled &&
    input.hasPullRequest &&
    input.pullRequestState === "open" &&
    !input.pullRequestIsDraft &&
    !input.pullRequestIsMerged &&
    input.pullRequestMergeable !== "CONFLICTING" &&
    input.aheadCount > 0 &&
    !input.hasUncommittedChanges;

  if (!canMergeFromPullRequestStatus) {
    return false;
  }

  if (capability === null) {
    return (
      input.pullRequestMergeable === "MERGEABLE" &&
      input.behindOfOrigin === 0 &&
      input.aheadOfOrigin === 0 &&
      !canMergeFromBase(input)
    );
  }

  return (
    capability.directMergeReady &&
    !capability.autoMergeEnabled &&
    !capability.mergeBlockedByQueue &&
    getAllowedDirectPullRequestMergeActionModels(input).length > 0
  );
}

function canEnablePrAutoMerge(input: BuildGitActionsInput): boolean {
  const capability = input.mergeCapability;
  return (
    input.githubFeaturesEnabled &&
    input.githubAutoMergeActionsEnabled &&
    input.hasPullRequest &&
    input.pullRequestState === "open" &&
    !input.pullRequestIsDraft &&
    !input.pullRequestIsMerged &&
    input.pullRequestMergeable !== "CONFLICTING" &&
    capability !== null &&
    !capability.autoMergeEnabled &&
    capability.canEnableAutoMerge &&
    !capability.mergeBlockedByQueue &&
    getAllowedAutoMergeEnableActionModels(input).length > 0
  );
}

function hasEnabledPrAutoMerge(input: BuildGitActionsInput): boolean {
  return (
    input.githubFeaturesEnabled &&
    input.hasPullRequest &&
    input.pullRequestUrl !== null &&
    input.mergeCapability?.autoMergeEnabled === true
  );
}

function getPullUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (!input.hasPullRemote) {
    return i18n.t("workspace.git.actions.unavailable.pullNoRemote");
  }
  if (input.hasUncommittedChanges) {
    return i18n.t("workspace.git.actions.unavailable.pullDirty");
  }
  if (input.behindOfOrigin === null) {
    return i18n.t("workspace.git.actions.unavailable.pullNoRemote");
  }
  if (input.behindOfOrigin === 0) {
    return i18n.t("workspace.git.actions.unavailable.pullUpToDate");
  }
  return undefined;
}

function getPushUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (!input.hasPushRemote) {
    return i18n.t("workspace.git.actions.unavailable.pushNoRemote");
  }
  if ((input.behindOfOrigin ?? 0) > 0) {
    return i18n.t("workspace.git.actions.unavailable.pushBehind");
  }
  if (hasPushableCommits(input)) {
    return undefined;
  }
  if (input.upstream === "gone") {
    return i18n.t("workspace.git.actions.unavailable.pushUpstreamGone");
  }
  return i18n.t("workspace.git.actions.unavailable.pushNothing");
}

function getPullAndPushUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (!input.hasPullRemote || !input.hasPushRemote) {
    return i18n.t("workspace.git.actions.unavailable.pullAndPushNoRemote");
  }
  if (input.hasUncommittedChanges) {
    return i18n.t("workspace.git.actions.unavailable.pullAndPushDirty");
  }
  if (input.behindOfOrigin === null) {
    return i18n.t("workspace.git.actions.unavailable.pullAndPushNoIncoming");
  }
  if (input.behindOfOrigin === 0 && input.aheadOfOrigin === 0) {
    return i18n.t("workspace.git.actions.unavailable.pullAndPushInSync");
  }
  if (input.behindOfOrigin === 0) {
    return i18n.t("workspace.git.actions.unavailable.pullAndPushNoIncoming");
  }
  if ((input.aheadOfOrigin ?? 0) === 0) {
    return i18n.t("workspace.git.actions.unavailable.pullAndPushNothingToPush");
  }
  return undefined;
}

function getCreatePrUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (!input.githubFeaturesEnabled) {
    return i18n.t("workspace.git.actions.unavailable.createPrNoForge", {
      brand: input.forgeBrandLabel,
      noun: input.forgeChangeRequestNoun,
    });
  }
  if (input.aheadCount === 0) {
    return i18n.t("workspace.git.actions.unavailable.createPrNoCommits");
  }
  return undefined;
}

function getMergeBranchUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (!input.baseRefAvailable) {
    return i18n.t("workspace.git.actions.unavailable.mergeNoBase");
  }
  if (input.hasUncommittedChanges) {
    return i18n.t("workspace.git.actions.unavailable.mergeDirty");
  }
  if (input.aheadCount === 0) {
    return i18n.t("workspace.git.actions.unavailable.mergeNothing");
  }
  return undefined;
}

function getMergeFromBaseUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (!input.baseRefAvailable) {
    return i18n.t("workspace.git.actions.unavailable.updateNoBase");
  }
  if (input.hasUncommittedChanges) {
    return i18n.t("workspace.git.actions.unavailable.updateDirty");
  }
  if (input.behindBaseCount === 0) {
    return i18n.t("workspace.git.actions.unavailable.updateCurrent", {
      baseRef: input.baseRefLabel,
    });
  }
  return undefined;
}

function getMergePrUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (!input.githubFeaturesEnabled) {
    return i18n.t("workspace.git.actions.unavailable.mergePrNoForge", {
      brand: input.forgeBrandLabel,
      noun: input.forgeChangeRequestNoun,
    });
  }
  if (!input.hasPullRequest) {
    return i18n.t("workspace.git.actions.unavailable.mergePrMissing");
  }
  if (input.pullRequestIsDraft) {
    return i18n.t("workspace.git.actions.unavailable.mergePrDraft");
  }
  if (input.pullRequestIsMerged) {
    return i18n.t("workspace.git.actions.unavailable.mergePrMerged");
  }
  if (input.pullRequestState === "closed") {
    return i18n.t("workspace.git.actions.unavailable.mergePrClosed");
  }
  if (input.pullRequestMergeable === "CONFLICTING") {
    return i18n.t("workspace.git.actions.unavailable.mergePrConflicts");
  }
  if (input.mergeCapability === null) {
    return undefined;
  }
  if (input.mergeCapability.mergeBlockedByQueue) {
    return i18n.t("workspace.git.actions.unavailable.mergePrQueue");
  }
  if (!input.mergeCapability.directMergeReady) {
    return i18n.t("workspace.git.actions.unavailable.mergePrNotReady", {
      brand: input.forgeBrandLabel,
      noun: input.forgeChangeRequestNoun,
    });
  }
  return undefined;
}

function shouldDisableMergePrAction(input: BuildGitActionsInput): boolean {
  return !canMergePr(input);
}

function shouldShowPullRequestAction(
  input: BuildGitActionsInput,
  id: PullRequestActionId,
): boolean {
  if (id === "pr") {
    return true;
  }
  if (id === "disable-pr-auto-merge") {
    return input.githubAutoMergeActionsEnabled && input.mergeCapability?.autoMergeEnabled === true;
  }
  if (isDirectPullRequestMergeActionId(id)) {
    return canMergePr(input) && getAllowedDirectPullRequestMergeActionIds(input).includes(id);
  }
  if (isEnablePullRequestAutoMergeActionId(id)) {
    return canEnablePrAutoMerge(input) && getAllowedAutoMergeEnableActionIds(input).includes(id);
  }
  return false;
}

function isDirectPullRequestMergeActionId(
  id: PullRequestActionId,
): id is PullRequestDirectMergeActionId {
  return PULL_REQUEST_DIRECT_MERGE_ACTION_MODELS.some((model) => model.id === id);
}

function isEnablePullRequestAutoMergeActionId(
  id: PullRequestActionId,
): id is PullRequestAutoMergeEnableActionId {
  return PULL_REQUEST_AUTO_MERGE_ENABLE_ACTION_MODELS.some((model) => model.id === id);
}

function getAllowedDirectPullRequestMergeActionIds(
  input: BuildGitActionsInput,
): PullRequestDirectMergeActionId[] {
  return getAllowedDirectPullRequestMergeActionModels(input).map((model) => model.id);
}

function getAllowedAutoMergeEnableActionIds(
  input: BuildGitActionsInput,
): PullRequestAutoMergeEnableActionId[] {
  return getAllowedAutoMergeEnableActionModels(input).map((model) => model.id);
}

function getAllowedDirectPullRequestMergeActionModels(
  input: BuildGitActionsInput,
): readonly PullRequestDirectMergeActionModel[] {
  return PULL_REQUEST_DIRECT_MERGE_ACTION_MODELS.filter((model) =>
    isPullRequestMergeMethodAllowed(input, model.method),
  );
}

function getAllowedAutoMergeEnableActionModels(
  input: BuildGitActionsInput,
): readonly PullRequestAutoMergeEnableActionModel[] {
  return PULL_REQUEST_AUTO_MERGE_ENABLE_ACTION_MODELS.filter((model) =>
    isPullRequestMergeMethodAllowed(input, model.method),
  );
}

function getPreferredDirectPullRequestMergeActionModel(
  input: BuildGitActionsInput,
): PullRequestDirectMergeActionModel | null {
  const allowed = getAllowedDirectPullRequestMergeActionModels(input);
  const preferred = input.mergeCapability?.preferredMethod ?? null;
  return allowed.find((model) => model.method === preferred) ?? allowed[0] ?? null;
}

function getPreferredEnablePullRequestAutoMergeActionModel(
  input: BuildGitActionsInput,
): PullRequestAutoMergeEnableActionModel | null {
  const allowed = getAllowedAutoMergeEnableActionModels(input);
  const preferred = input.mergeCapability?.preferredMethod ?? null;
  return allowed.find((model) => model.method === preferred) ?? allowed[0] ?? null;
}

function isPullRequestMergeMethodAllowed(
  input: BuildGitActionsInput,
  method: CheckoutPrMergeMethod,
): boolean {
  const capability = input.mergeCapability;
  if (capability === null) {
    return true;
  }
  return capability.allowedMethods.includes(method);
}
