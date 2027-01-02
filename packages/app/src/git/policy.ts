import type { ReactElement } from "react";

import type { ActionStatus } from "@/components/ui/dropdown-menu";
import { i18n } from "@/i18n/i18next";
import type {
  CheckoutPrMergeMethod,
  CheckoutStatusResponse,
  PullRequestMergeable,
} from "@getpaseo/protocol/messages";

import type { GitCommandId } from "./commands";
import type { MergeCapability } from "./merge-capability";

export type GitActionId =
  | "fetch"
  | "pull"
  | "pull-rebase"
  | "push"
  | "force-push"
  | "sync"
  | "commit"
  | "commit-and-push"
  | "commit-push-and-create-pr"
  | "create-pr"
  | "view-pr"
  | "merge-pr-squash"
  | "merge-pr-merge"
  | "merge-pr-rebase"
  | "enable-pr-auto-merge-squash"
  | "enable-pr-auto-merge-merge"
  | "enable-pr-auto-merge-rebase"
  | "disable-pr-auto-merge"
  | "merge-branch"
  | "merge-from-base";

/** What a menu row says under its label. The moment is worded when the row is drawn. */
export type GitActionDetail =
  | { kind: "text"; text: string; tone: "muted" | "warning" }
  | { kind: "last-fetched"; at: string };

export interface GitAction {
  id: GitActionId;
  /**
   * The registry action that runs this. Absent for a choice only the menu offers, such as a
   * second merge method.
   */
  commandId?: GitCommandId;
  label: string;
  /** A shorter label for the primary button. The menu shows `label`. */
  buttonLabel?: string;
  pendingLabel: string;
  successLabel: string;
  disabled: boolean;
  status: ActionStatus;
  /** Why the action cannot run now. It stays listed, and running it shows this instead. */
  unavailableMessage?: string;
  detail?: GitActionDetail;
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

export interface GitActionRuntimeState {
  disabled: boolean;
  status: ActionStatus;
  icon?: ReactElement;
  handler: () => void;
}

type CheckoutStatusPayload = CheckoutStatusResponse["payload"];
export type CheckoutFetchState = NonNullable<CheckoutStatusPayload["fetchState"]>;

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
  /** Picks the forge's wording in labels, such as "MR" for GitLab's merge requests. */
  changeRequestContext: "mr" | undefined;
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
  hasConflicts: boolean;
  /** Null when the daemon does not fetch for this checkout, or does not report it. */
  fetchState: CheckoutFetchState | null;
  /** Older daemons only report origin and branch-specific remotes. */
  hasConfiguredRemote?: boolean;
  /** The host can run Fetch, Sync, Pull (Rebase) and Force Push. */
  supportsRemoteOps: boolean;
  shipDefault: "merge" | "pr";
  runtime: Record<GitActionId, GitActionRuntimeState>;
}

type PullRequestDirectMergeActionId = Extract<
  GitActionId,
  "merge-pr-squash" | "merge-pr-merge" | "merge-pr-rebase"
>;
type PullRequestAutoMergeEnableActionId = Extract<
  GitActionId,
  "enable-pr-auto-merge-squash" | "enable-pr-auto-merge-merge" | "enable-pr-auto-merge-rebase"
>;

interface PullRequestMergeMethodModel<Id extends GitActionId> {
  readonly id: Id;
  readonly method: CheckoutPrMergeMethod;
}

const DIRECT_MERGE_MODELS: readonly PullRequestMergeMethodModel<PullRequestDirectMergeActionId>[] =
  [
    { id: "merge-pr-squash", method: "squash" },
    { id: "merge-pr-merge", method: "merge" },
    { id: "merge-pr-rebase", method: "rebase" },
  ];

const AUTO_MERGE_ENABLE_MODELS: readonly PullRequestMergeMethodModel<PullRequestAutoMergeEnableActionId>[] =
  [
    { id: "enable-pr-auto-merge-squash", method: "squash" },
    { id: "enable-pr-auto-merge-merge", method: "merge" },
    { id: "enable-pr-auto-merge-rebase", method: "rebase" },
  ];

export function narrowPullRequestState(state: string | null | undefined): "open" | "closed" | null {
  if (state === "open") return "open";
  if (state === "closed") return "closed";
  return null;
}

export function buildGitActions(input: BuildGitActionsInput): GitActions {
  if (!input.isGit) {
    return { primary: null, secondary: [], menu: [] };
  }

  const secondary = getActionGroups(input)
    .filter((group) => group.length > 0)
    .flatMap((group, groupIndex) =>
      group.map((id, index) => buildAction(input, id, groupIndex > 0 && index === 0)),
    );
  const primaryId = getPrimaryActionId(input);
  const primary = secondary.find((action) => action.id === primaryId) ?? null;

  return { primary, secondary, menu: [] };
}

/**
 * The actions a flattened list shows after the primary. `secondary` keeps the actions the policy
 * can promote to `primary`, so a flattening consumer has to drop the promoted one by id or it
 * renders it twice.
 */
export function actionsWithoutPrimary(gitActions: GitActions): GitAction[] {
  const primaryActionId = gitActions.primary?.id;
  return [...gitActions.secondary, ...gitActions.menu].filter(
    (action) => action.id !== primaryActionId,
  );
}

function canFetch(input: BuildGitActionsInput): boolean {
  return input.supportsRemoteOps && input.hasConfiguredRemote !== false;
}

function getActionGroups(input: BuildGitActionsInput): GitActionId[][] {
  const remoteOps = input.supportsRemoteOps;
  const feature = !input.isOnBaseBranch;
  const sync: GitActionId[] = [
    ...(canFetch(input) ? (["fetch"] as const) : []),
    "pull",
    ...(remoteOps ? (["pull-rebase"] as const) : []),
    "push",
    ...(remoteOps ? (["force-push", "sync"] as const) : []),
  ];
  const commit: GitActionId[] = [
    "commit",
    "commit-and-push",
    ...(feature ? (["commit-push-and-create-pr"] as const) : []),
  ];
  if (!feature) {
    return [sync, commit];
  }
  const branch: GitActionId[] = [
    ...(input.canMergeLocally ? (["merge-branch"] as const) : []),
    "merge-from-base",
  ];
  return [sync, commit, getPullRequestActionIds(input), branch];
}

function getPullRequestActionIds(input: BuildGitActionsInput): GitActionId[] {
  const ids: GitActionId[] = [hasPullRequestLink(input) ? "view-pr" : "create-pr"];
  if (canMergePr(input)) {
    ids.push(...getAllowedModels(input, DIRECT_MERGE_MODELS).map((model) => model.id));
  }
  if (canEnablePrAutoMerge(input)) {
    ids.push(...getAllowedModels(input, AUTO_MERGE_ENABLE_MODELS).map((model) => model.id));
  }
  if (input.githubAutoMergeActionsEnabled && input.mergeCapability?.autoMergeEnabled === true) {
    ids.push("disable-pr-auto-merge");
  }
  return ids;
}

function getPrimaryActionId(input: BuildGitActionsInput): GitActionId | null {
  const floor = canFetch(input) ? "fetch" : null;
  // Conflicts keep Commit in place, unavailable, until they are resolved.
  if (input.hasConflicts || input.hasUncommittedChanges) {
    return "commit";
  }
  if (canPull(input)) {
    return "pull";
  }
  if (canPush(input)) {
    return "push";
  }
  // An open pull request is the branch's way to ship: merge it once it is ready, and until then
  // promote nothing else.
  if (hasOpenPullRequest(input)) {
    return canMergePr(input) ? (getPreferredDirectMergeActionId(input) ?? floor) : floor;
  }
  if (input.shipDefault === "pr" && canCreatePr(input)) {
    return "create-pr";
  }
  if (!input.isOnBaseBranch && input.canMergeLocally && input.aheadCount > 0) {
    return "merge-branch";
  }
  if (canMergeFromBase(input)) {
    return "merge-from-base";
  }
  return floor;
}

interface ActionPresentation {
  commandId?: GitCommandId;
  label: string;
  buttonLabel?: string;
  pendingLabel: string;
  successLabel: string;
  unavailableMessage?: string;
  detail?: GitActionDetail;
  disabled?: boolean;
}

function buildAction(
  input: BuildGitActionsInput,
  id: GitActionId,
  startsGroup: boolean,
): GitAction {
  const runtime = input.runtime[id];
  const { unavailableMessage, disabled, ...presentation } = presentAction(input, id);
  return {
    ...presentation,
    id,
    disabled: runtime.disabled || disabled === true,
    status: runtime.status,
    unavailableMessage: runtime.disabled ? undefined : unavailableMessage,
    icon: runtime.icon,
    startsGroup,
    handler: runtime.handler,
  };
}

/** The label, pending label and success label stored under one translation key. */
function labelsFor(
  input: BuildGitActionsInput,
  key: string,
): Pick<ActionPresentation, "label" | "pendingLabel" | "successLabel"> {
  const options = { context: input.changeRequestContext };
  return {
    label: i18n.t(`workspace.git.actions.${key}.label`, options),
    pendingLabel: i18n.t(`workspace.git.actions.${key}.pending`, options),
    successLabel: i18n.t(`workspace.git.actions.${key}.success`, options),
  };
}

function presentAction(input: BuildGitActionsInput, id: GitActionId): ActionPresentation {
  switch (id) {
    case "fetch":
      return {
        commandId: "paseo.git.fetch",
        ...labelsFor(input, "fetch"),
        detail: getFetchDetail(input.fetchState),
      };
    case "pull":
      return {
        commandId: "paseo.git.pull",
        ...labelsFor(input, "pull"),
        unavailableMessage: getPullUnavailableMessage(input),
      };
    case "pull-rebase":
      return {
        commandId: "paseo.git.pull.rebase",
        ...labelsFor(input, "pullRebase"),
        unavailableMessage: getPullUnavailableMessage(input),
      };
    case "push":
      return {
        commandId: "paseo.git.push",
        ...labelsFor(input, getPushLabelKey(input)),
        unavailableMessage: getPushUnavailableMessage(input),
      };
    case "force-push":
      return {
        commandId: "paseo.git.push.force",
        ...labelsFor(input, "forcePush"),
        unavailableMessage: getForcePushUnavailableMessage(input),
      };
    case "sync":
      return {
        commandId: "paseo.git.sync",
        ...labelsFor(input, "sync"),
        unavailableMessage: getSyncUnavailableMessage(input),
      };
    case "commit":
      return {
        commandId: "paseo.git.commit",
        ...labelsFor(input, "commit"),
        unavailableMessage: getCommitUnavailableMessage(input),
        detail: getCommitDetail(input),
      };
    case "commit-and-push":
      return {
        commandId: "paseo.git.commit.push",
        ...labelsFor(input, "commitAndPush"),
        unavailableMessage:
          getCommitUnavailableMessage(input) ?? getPushAfterCommitUnavailableMessage(input),
      };
    case "commit-push-and-create-pr":
      return {
        commandId: "paseo.git.commit.pr",
        ...labelsFor(input, "commitPushAndCreatePr"),
        unavailableMessage: getCommitPushAndCreatePrUnavailableMessage(input),
      };
    case "create-pr":
      return {
        commandId: "paseo.git.pr.create",
        ...labelsFor(input, "createPr"),
        unavailableMessage: getCreatePrUnavailableMessage(input),
      };
    case "view-pr":
      return presentViewPr(input);
    case "disable-pr-auto-merge":
      return presentDisableAutoMerge(input);
    case "merge-branch":
      return {
        commandId: "paseo.git.branch.merge",
        ...labelsFor(input, "mergeBranch"),
        unavailableMessage: getMergeBranchUnavailableMessage(input),
      };
    case "merge-from-base":
      return {
        commandId: "paseo.git.branch.update",
        ...labelsFor(input, "mergeFromBase"),
        label: i18n.t("workspace.git.actions.mergeFromBase.label", { baseRef: input.baseRefLabel }),
        unavailableMessage: getMergeFromBaseUnavailableMessage(input),
      };
    default:
      return presentMergeMethodAction(input, id);
  }
}

/** The choices that pick how a pull request is merged, now or once its checks pass. */
function presentMergeMethodAction(
  input: BuildGitActionsInput,
  id: PullRequestDirectMergeActionId | PullRequestAutoMergeEnableActionId,
): ActionPresentation {
  switch (id) {
    case "merge-pr-squash":
      return presentDirectMerge(input, id, "squash");
    case "merge-pr-merge":
      return presentDirectMerge(input, id, "merge");
    case "merge-pr-rebase":
      return presentDirectMerge(input, id, "rebase");
    case "enable-pr-auto-merge-squash":
      return presentEnableAutoMerge("enableSquash");
    case "enable-pr-auto-merge-merge":
      return presentEnableAutoMerge("enableMerge");
    case "enable-pr-auto-merge-rebase":
      return presentEnableAutoMerge("enableRebase");
  }
}

function presentViewPr(input: BuildGitActionsInput): ActionPresentation {
  const label = i18n.t("workspace.git.actions.viewPr", { context: input.changeRequestContext });
  return {
    commandId: "paseo.git.pr.view",
    label,
    pendingLabel: label,
    successLabel: label,
    unavailableMessage: input.githubFeaturesEnabled
      ? undefined
      : i18n.t("workspace.git.actions.unavailable.viewPrNoForge", {
          brand: input.forgeBrandLabel,
          noun: input.forgeChangeRequestNoun,
        }),
  };
}

function presentDirectMerge(
  input: BuildGitActionsInput,
  id: PullRequestDirectMergeActionId,
  method: CheckoutPrMergeMethod,
): ActionPresentation {
  const options = { context: input.changeRequestContext };
  return {
    commandId: id === getPreferredDirectMergeActionId(input) ? "paseo.git.pr.merge" : undefined,
    label: i18n.t(`workspace.git.actions.mergePr.${method}`, options),
    buttonLabel: i18n.t("workspace.git.actions.mergePr.label", options),
    pendingLabel: i18n.t("workspace.git.actions.mergePr.pending", options),
    successLabel: i18n.t("workspace.git.actions.mergePr.success", options),
  };
}

function presentEnableAutoMerge(
  key: "enableSquash" | "enableMerge" | "enableRebase",
): ActionPresentation {
  return {
    label: i18n.t(`workspace.git.actions.autoMerge.${key}`),
    pendingLabel: i18n.t("workspace.git.actions.autoMerge.enabling"),
    successLabel: i18n.t("workspace.git.actions.autoMerge.enabled"),
  };
}

function presentDisableAutoMerge(input: BuildGitActionsInput): ActionPresentation {
  const canDisable = input.mergeCapability?.canDisableAutoMerge === true;
  return {
    label: i18n.t("workspace.git.actions.autoMerge.enabled"),
    pendingLabel: i18n.t("workspace.git.actions.autoMerge.disabling"),
    successLabel: i18n.t("workspace.git.actions.autoMerge.disabled"),
    disabled: !canDisable,
    unavailableMessage: canDisable
      ? undefined
      : i18n.t("workspace.git.actions.unavailable.autoMergeCannotDisable"),
  };
}

function getFetchDetail(fetchState: CheckoutFetchState | null): GitActionDetail | undefined {
  if (!fetchState) {
    return undefined;
  }
  if (fetchState.lastError !== null) {
    return { kind: "text", text: fetchState.lastError, tone: "warning" };
  }
  if (fetchState.lastFetchedAt !== null) {
    return { kind: "last-fetched", at: fetchState.lastFetchedAt };
  }
  return undefined;
}

function hasUnpublishedBranch(input: Pick<BuildGitActionsInput, "upstream">): boolean {
  return input.upstream === "none" || input.upstream === "gone";
}

export function getPushLabelKey(
  input: Pick<BuildGitActionsInput, "hasPushRemote" | "upstream">,
): "push" | "publish" | "republish" {
  if (!input.hasPushRemote || !hasUnpublishedBranch(input)) {
    return "push";
  }
  return input.upstream === "gone" ? "republish" : "publish";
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
    case "gone":
      // Publishing creates the remote branch, so it has something to do without new commits.
      return true;
    case "unknown":
      // The upstream is unreadable, so nothing counts the commits left to send. Paseo worktrees
      // push whenever the branch is ahead of its base.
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

function hasPullRequestLink(input: BuildGitActionsInput): boolean {
  return input.hasPullRequest && input.pullRequestUrl !== null;
}

function hasOpenPullRequest(input: BuildGitActionsInput): boolean {
  return input.hasPullRequest && input.pullRequestState === "open" && !input.pullRequestIsMerged;
}

function canCreatePr(input: BuildGitActionsInput): boolean {
  return (
    !input.isOnBaseBranch &&
    input.githubFeaturesEnabled &&
    !input.hasPullRequest &&
    input.aheadCount > 0
  );
}

function canMergePr(input: BuildGitActionsInput): boolean {
  const capability = input.mergeCapability;
  const canMergeFromPullRequestStatus =
    input.githubFeaturesEnabled &&
    hasOpenPullRequest(input) &&
    !input.pullRequestIsDraft &&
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
    getAllowedModels(input, DIRECT_MERGE_MODELS).length > 0
  );
}

function canEnablePrAutoMerge(input: BuildGitActionsInput): boolean {
  const capability = input.mergeCapability;
  return (
    input.githubFeaturesEnabled &&
    input.githubAutoMergeActionsEnabled &&
    hasOpenPullRequest(input) &&
    !input.pullRequestIsDraft &&
    input.pullRequestMergeable !== "CONFLICTING" &&
    capability !== null &&
    !capability.autoMergeEnabled &&
    capability.canEnableAutoMerge &&
    !capability.mergeBlockedByQueue
  );
}

function getAllowedModels<Id extends GitActionId>(
  input: BuildGitActionsInput,
  models: readonly PullRequestMergeMethodModel<Id>[],
): readonly PullRequestMergeMethodModel<Id>[] {
  const capability = input.mergeCapability;
  if (capability === null) {
    return models;
  }
  return models.filter((model) => capability.allowedMethods.includes(model.method));
}

function getPreferredDirectMergeActionId(
  input: BuildGitActionsInput,
): PullRequestDirectMergeActionId | null {
  const allowed = getAllowedModels(input, DIRECT_MERGE_MODELS);
  const preferred = input.mergeCapability?.preferredMethod ?? null;
  const model = allowed.find((candidate) => candidate.method === preferred) ?? allowed[0];
  return model?.id ?? null;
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
  if (!hasPushableCommits(input)) {
    return i18n.t("workspace.git.actions.unavailable.pushNothing");
  }
  return undefined;
}

/** A force push is for replacing what the upstream has, so being behind does not stop it. */
function getForcePushUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (!input.hasPushRemote) {
    return i18n.t("workspace.git.actions.unavailable.pushNoRemote");
  }
  if (hasUnpublishedBranch(input)) {
    return i18n.t("workspace.git.actions.unavailable.forcePushUnpublished");
  }
  if (input.aheadOfOrigin === 0) {
    return i18n.t("workspace.git.actions.unavailable.pushNothing");
  }
  return undefined;
}

function getSyncUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (input.hasConflicts) {
    return i18n.t("workspace.git.actions.unavailable.syncConflicts");
  }
  if (!input.hasPullRemote || !input.hasPushRemote) {
    return i18n.t("workspace.git.actions.unavailable.syncNoRemote");
  }
  if (input.hasUncommittedChanges) {
    return i18n.t("workspace.git.actions.unavailable.syncDirty");
  }
  if (hasUnpublishedBranch(input)) {
    return i18n.t("workspace.git.actions.unavailable.syncUnpublished");
  }
  if (input.behindOfOrigin === 0 && input.aheadOfOrigin === 0) {
    return i18n.t("workspace.git.actions.unavailable.syncInSync");
  }
  return undefined;
}

function getCommitUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (input.hasConflicts) {
    return i18n.t("workspace.git.actions.unavailable.commitConflicts");
  }
  if (!input.hasUncommittedChanges) {
    return i18n.t("workspace.git.actions.unavailable.commitNothing");
  }
  return undefined;
}

/** Conflicts are why the primary button stopped working, so the menu says it without a press. */
function getCommitDetail(input: BuildGitActionsInput): GitActionDetail | undefined {
  const message = input.hasConflicts ? getCommitUnavailableMessage(input) : undefined;
  return message === undefined ? undefined : { kind: "text", text: message, tone: "muted" };
}

/** Whether the push that follows a commit can land. */
function getPushAfterCommitUnavailableMessage(input: BuildGitActionsInput): string | undefined {
  if (!input.hasPushRemote) {
    return i18n.t("workspace.git.actions.unavailable.pushNoRemote");
  }
  if ((input.behindOfOrigin ?? 0) > 0) {
    return i18n.t("workspace.git.actions.unavailable.pushBehind");
  }
  return undefined;
}

function getCommitPushAndCreatePrUnavailableMessage(
  input: BuildGitActionsInput,
): string | undefined {
  if (input.hasConflicts) {
    return i18n.t("workspace.git.actions.unavailable.commitConflicts");
  }
  if (!input.githubFeaturesEnabled) {
    return i18n.t("workspace.git.actions.unavailable.createPrNoForge", {
      brand: input.forgeBrandLabel,
      noun: input.forgeChangeRequestNoun,
    });
  }
  if (input.hasPullRequest) {
    return i18n.t("workspace.git.actions.unavailable.createPrExists", {
      noun: input.forgeChangeRequestNoun,
    });
  }
  return getCommitUnavailableMessage(input) ?? getPushAfterCommitUnavailableMessage(input);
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
