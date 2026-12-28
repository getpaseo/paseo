import { useState, useCallback, useEffect, useMemo, type ReactElement } from "react";
import Info from "lucide-react-native/icons/info";
import { withUnistyles } from "react-native-unistyles";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import { useTranslation } from "react-i18next";
import type { Theme } from "@/styles/theme";
import { getForgePresentation, type Forge } from "@/git/forge";
import { ForgeBrandIcon, getForgeBrandColorMapping } from "@/git/forge-icon";
import { GIT_ACTION_ICONS } from "@/git/action-icons";
import { type CheckoutGitAsyncActionId, useCheckoutGitActionsStore } from "@/git/actions-store";
import { useGitErrorToast } from "@/git/error-log";
import { type CheckoutStatusPayload, useCheckoutStatusQuery } from "@/git/use-status-query";
import { useCheckoutPrStatusQuery } from "@/git/use-pr-status-query";
import {
  buildGitActions,
  getPushLabelKey,
  narrowPullRequestState,
  readBaseBranchRelation,
  readSyncRemotes,
  readUpstreamState,
  type BaseBranchRelation,
  type BuildGitActionsInput,
  type GitAction,
  type GitActionId,
  type GitActions,
  type SyncRemotes,
} from "@/git/policy";
import { deriveMergeCapability } from "@/git/merge-capability";
import type { CheckoutPrMergeMethod } from "@getpaseo/protocol/messages";
import { openForgeUrl } from "@/git/open-forge-url";
import { useToast } from "@/contexts/toast-context";
import { useSessionStore } from "@/stores/session-store";
import { useHostFeature } from "@/runtime/host-features";
import { readValidatedString } from "@/storage/validated-storage";

import { usePrWatchSetup } from "@/git/pull-request-panel/watch-action";
export type { GitActionId, GitAction, GitActions } from "@/git/policy";

const forgeMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedInfo = withUnistyles(Info, (theme) => ({ color: theme.colors.foreground }));

export function useGitActionRunner(): (action: GitAction) => void {
  const toast = useToast();

  return useCallback(
    (action: GitAction) => {
      if (action.disabled) return;
      if (action.unavailableMessage) {
        toast.show(action.unavailableMessage, {
          durationMs: 3200,
          icon: <ThemedInfo size={16} />,
        });
        return;
      }
      action.handler();
    },
    [toast],
  );
}

/**
 * The leading icon for every change-request action (create/view/merge) is the
 * forge's brand mark, tinted in its brand color (the GitLab tanuki orange, etc).
 * GitHub and unknown forges have no brand color and render in a neutral tone.
 * The merge variants all share this one icon, so we build it once.
 */
function renderForgePrIcon(forge: Forge): ReactElement {
  const icon = getForgePresentation(forge).icon;
  return (
    <ForgeBrandIcon
      iconKind={icon}
      size={16}
      uniProps={getForgeBrandColorMapping(icon) ?? forgeMutedColorMapping}
    />
  );
}

function forgeVocabulary(forge: Forge): { context: "mr" | undefined } {
  return { context: getForgePresentation(forge).changeRequestContext };
}

function openURLInNewTab(url: string): void {
  void openForgeUrl(url);
}

function formatBaseRefLabel(baseRef: string | undefined, fallbackLabel: string): string {
  if (!baseRef) return fallbackLabel;
  const trimmed = baseRef.replace(/^refs\/(heads|remotes)\//, "").trim();
  return trimmed.startsWith("origin/") ? trimmed.slice("origin/".length) : trimmed;
}

const NO_SYNC_REMOTES: SyncRemotes = { hasPullRemote: false, hasPushRemote: false };
const NOT_ON_A_BASE: BaseBranchRelation = { isOnBaseBranch: false, canMergeLocally: false };

type CheckoutFacts = Pick<
  BuildGitActionsInput,
  | "hasPullRemote"
  | "hasPushRemote"
  | "upstream"
  | "isPaseoOwnedWorktree"
  | "isOnBaseBranch"
  | "canMergeLocally"
  | "hasUncommittedChanges"
  | "hasConflicts"
  | "fetchState"
  | "aheadCount"
  | "behindBaseCount"
  | "aheadOfOrigin"
  | "behindOfOrigin"
>;

type PullRequestFacts = Pick<
  BuildGitActionsInput,
  | "hasPullRequest"
  | "pullRequestUrl"
  | "pullRequestState"
  | "pullRequestIsDraft"
  | "pullRequestIsMerged"
  | "pullRequestMergeable"
  | "mergeCapability"
>;

function readPullRequestFacts(
  prStatus: ReturnType<typeof useCheckoutPrStatusQuery>["status"],
): PullRequestFacts {
  return {
    hasPullRequest: Boolean(prStatus?.url),
    pullRequestUrl: prStatus?.url ?? null,
    pullRequestState: narrowPullRequestState(prStatus?.state),
    pullRequestIsDraft: prStatus?.isDraft ?? false,
    pullRequestIsMerged: prStatus?.isMerged ?? false,
    pullRequestMergeable: prStatus?.mergeable ?? "UNKNOWN",
    mergeCapability: deriveMergeCapability(prStatus?.forgeSpecific, prStatus?.github),
  };
}

function readCheckoutFacts(gitStatus: CheckoutStatusPayload | null): CheckoutFacts {
  return {
    ...(gitStatus ? readSyncRemotes(gitStatus) : NO_SYNC_REMOTES),
    ...(gitStatus ? readBaseBranchRelation(gitStatus) : NOT_ON_A_BASE),
    upstream: gitStatus ? readUpstreamState(gitStatus) : "unknown",
    isPaseoOwnedWorktree: gitStatus?.isPaseoOwnedWorktree ?? false,
    hasUncommittedChanges: Boolean(gitStatus?.isDirty),
    hasConflicts: gitStatus?.hasConflicts === true,
    fetchState: gitStatus?.fetchState ?? null,
    aheadCount: gitStatus?.aheadBehind?.ahead ?? 0,
    behindBaseCount: gitStatus?.aheadBehind?.behind ?? 0,
    aheadOfOrigin: gitStatus?.aheadOfOrigin ?? null,
    behindOfOrigin: gitStatus?.behindOfOrigin ?? null,
  };
}

interface UseGitActionsInput {
  workspaceId?: string | null;
  serverId: string;
  cwd: string;
}

interface UseGitActionsResult {
  watchDialog: ReactElement | null;
  gitActions: GitActions;
  isGit: boolean;
}

interface OperationToasts {
  success: string;
  failure: string;
}

export function useGitActions({
  serverId,
  workspaceId,
  cwd,
}: UseGitActionsInput): UseGitActionsResult {
  const { t } = useTranslation();
  const toast = useToast();
  const reportError = useGitErrorToast();
  const [shipDefault, setShipDefault] = useState<"merge" | "pr">("pr");

  const { status, isLoading: isStatusLoading } = useCheckoutStatusQuery({ serverId, cwd });
  const gitStatus = status && status.isGit ? status : null;
  const isGit = Boolean(gitStatus);
  const baseRef = gitStatus?.baseRef ?? undefined;

  const {
    status: prStatus,
    githubFeaturesEnabled,
    forge,
  } = useCheckoutPrStatusQuery({
    serverId,
    cwd,
    enabled: isGit,
  });
  const prIcon = useMemo(() => renderForgePrIcon(forge), [forge]);
  const baseRefLabel = useMemo(
    () => formatBaseRefLabel(baseRef, t("workspace.git.diff.base")),
    [baseRef, t],
  );

  // Ship default persistence
  const shipDefaultStorageKey = useMemo(() => {
    if (!gitStatus?.repoRoot) {
      return null;
    }
    return `@paseo:changes-ship-default:${gitStatus.repoRoot}`;
  }, [gitStatus?.repoRoot]);

  useEffect(() => {
    if (!shipDefaultStorageKey) {
      setShipDefault("pr");
      return;
    }
    let isActive = true;
    setShipDefault("pr");
    readValidatedString(AsyncStorage, shipDefaultStorageKey, z.enum(["pr", "merge"]))
      .then((value) => {
        if (!isActive) return;
        if (value) {
          setShipDefault(value);
          return;
        }
        setShipDefault("pr");
        return;
      })
      .catch(() => undefined);
    return () => {
      isActive = false;
    };
  }, [shipDefaultStorageKey]);

  const persistShipDefault = useCallback(
    async (next: "merge" | "pr") => {
      setShipDefault(next);
      if (!shipDefaultStorageKey) return;
      try {
        await AsyncStorage.setItem(shipDefaultStorageKey, next);
      } catch {
        // Ignore persistence failures; default will reset to "pr".
      }
    },
    [shipDefaultStorageKey],
  );

  const statuses = useCheckoutGitActionsStore((s) => s.getStatuses({ serverId, cwd }));
  const isBusy = useCheckoutGitActionsStore((s) => s.isBusy({ serverId, cwd }));
  // COMPAT(checkoutRemoteOps): added in v0.23.0, remove gate after 2027-06-28.
  const supportsRemoteOps = useHostFeature(serverId, "checkoutRemoteOps");
  const githubAutoMergeActionsEnabled = useSessionStore(
    (s) =>
      s.sessions[serverId]?.serverInfo?.features?.checkoutForgeSetAutoMerge === true ||
      s.sessions[serverId]?.serverInfo?.features?.checkoutGithubSetAutoMerge === true,
  );

  const pushLabelKey = getPushLabelKey(readCheckoutFacts(gitStatus));
  const pushSuccessKey = `${pushLabelKey}.success`;
  // Publishing makes the remote branch, so it reads as a cloud action the way fetching does.
  const pushIcon = pushLabelKey === "push" ? GIT_ACTION_ICONS.push : GIT_ACTION_ICONS.publish;

  const handlers = useMemo(() => {
    const store = useCheckoutGitActionsStore.getState();
    const target = { serverId, cwd };
    const vocabulary = forgeVocabulary(forge);

    function report(operation: Promise<void>, { success, failure }: OperationToasts) {
      void operation
        .then(() => toast.show(success, { variant: "success" }))
        .catch((error) => reportError(error, failure));
    }

    function toasts(successKey: string, failureKey: string): OperationToasts {
      return {
        success: t(`workspace.git.actions.${successKey}`, vocabulary),
        failure: t(`workspace.git.actions.toasts.${failureKey}`),
      };
    }

    function mergePr(method: CheckoutPrMergeMethod) {
      void persistShipDefault("pr");
      report(store.mergePr({ ...target, method }), toasts("mergePr.success", "failedMergePr"));
    }

    function enableAutoMerge(method: CheckoutPrMergeMethod) {
      void persistShipDefault("pr");
      report(
        store.enablePrAutoMerge({ ...target, method }),
        toasts("autoMerge.enabled", "failedEnableAutoMerge"),
      );
    }

    function withBaseRef(run: (baseRef: string) => void) {
      if (!baseRef) {
        toast.error(t("workspace.git.actions.toasts.baseRefUnavailable"));
        return;
      }
      run(baseRef);
    }

    return {
      commit: () => report(store.commit(target), toasts("commit.success", "failedCommit")),
      commitAndPush: () =>
        report(store.commitAndPush(target), toasts("commitAndPush.success", "failedCommitAndPush")),
      commitPushAndCreatePr: () => {
        void persistShipDefault("pr");
        report(
          store.commitPushAndCreatePr(target),
          toasts("commitPushAndCreatePr.success", "failedCommitPushAndCreatePr"),
        );
      },
      fetch: () => report(store.fetch(target), toasts("fetch.success", "failedFetch")),
      pull: () => report(store.pull(target), toasts("pull.success", "failedPull")),
      pullRebase: () =>
        report(store.pullRebase(target), toasts("pullRebase.success", "failedPull")),
      push: () => report(store.push(target), toasts(pushSuccessKey, "failedPush")),
      forcePush: () =>
        report(store.forcePush(target), toasts("forcePush.success", "failedForcePush")),
      sync: () => report(store.sync(target), toasts("sync.success", "failedSync")),
      createPr: () => {
        void persistShipDefault("pr");
        report(store.createPr(target), toasts("createPr.success", "failedCreatePr"));
      },
      viewPr: () => {
        if (prStatus?.url) {
          openURLInNewTab(prStatus.url);
        }
      },
      mergePr,
      enableAutoMerge,
      disableAutoMerge: () =>
        report(
          store.disablePrAutoMerge(target),
          toasts("autoMerge.disabled", "failedDisableAutoMerge"),
        ),
      mergeBranch: () =>
        withBaseRef((ref) => {
          void persistShipDefault("merge");
          report(
            store.mergeBranch({ ...target, baseRef: ref }),
            toasts("mergeBranch.success", "failedMerge"),
          );
        }),
      mergeFromBase: () =>
        withBaseRef((ref) =>
          report(
            store.mergeFromBase({ ...target, baseRef: ref }),
            toasts("mergeFromBase.success", "failedMergeFromBase"),
          ),
        ),
    };
  }, [
    baseRef,
    cwd,
    forge,
    persistShipDefault,
    prStatus?.url,
    pushSuccessKey,
    reportError,
    serverId,
    t,
    toast,
  ]);

  const actionsDisabled = !isGit || Boolean(status?.error) || isStatusLoading;
  const runtime = useMemo<BuildGitActionsInput["runtime"]>(() => {
    // While one operation changes the checkout, no other one can start.
    function operation(
      actionId: GitActionId & CheckoutGitAsyncActionId,
      icon: ReactElement,
      handler: () => void,
    ) {
      return {
        disabled: actionsDisabled || isBusy,
        status: statuses[actionId] ?? "idle",
        icon,
        handler,
      };
    }

    return {
      commit: operation("commit", GIT_ACTION_ICONS.commit, handlers.commit),
      "commit-and-push": operation(
        "commit-and-push",
        GIT_ACTION_ICONS.commit,
        handlers.commitAndPush,
      ),
      "commit-push-and-create-pr": operation(
        "commit-push-and-create-pr",
        GIT_ACTION_ICONS.commit,
        handlers.commitPushAndCreatePr,
      ),
      fetch: operation("fetch", GIT_ACTION_ICONS.fetch, handlers.fetch),
      pull: operation("pull", GIT_ACTION_ICONS.pull, handlers.pull),
      "pull-rebase": operation("pull-rebase", GIT_ACTION_ICONS.pull, handlers.pullRebase),
      push: operation("push", pushIcon, handlers.push),
      "force-push": operation("force-push", GIT_ACTION_ICONS.push, handlers.forcePush),
      sync: operation("sync", GIT_ACTION_ICONS.sync, handlers.sync),
      "create-pr": operation("create-pr", prIcon, handlers.createPr),
      // Opening a page changes nothing, so it waits for no operation.
      "view-pr": {
        disabled: actionsDisabled,
        status: "idle",
        icon: prIcon,
        handler: handlers.viewPr,
      },
      "merge-pr-squash": operation("merge-pr-squash", prIcon, () => handlers.mergePr("squash")),
      "merge-pr-merge": operation("merge-pr-merge", prIcon, () => handlers.mergePr("merge")),
      "merge-pr-rebase": operation("merge-pr-rebase", prIcon, () => handlers.mergePr("rebase")),
      "enable-pr-auto-merge-squash": operation("enable-pr-auto-merge-squash", prIcon, () =>
        handlers.enableAutoMerge("squash"),
      ),
      "enable-pr-auto-merge-merge": operation("enable-pr-auto-merge-merge", prIcon, () =>
        handlers.enableAutoMerge("merge"),
      ),
      "enable-pr-auto-merge-rebase": operation("enable-pr-auto-merge-rebase", prIcon, () =>
        handlers.enableAutoMerge("rebase"),
      ),
      "disable-pr-auto-merge": operation(
        "disable-pr-auto-merge",
        prIcon,
        handlers.disableAutoMerge,
      ),
      "merge-branch": operation("merge-branch", GIT_ACTION_ICONS.merge, handlers.mergeBranch),
      "merge-from-base": operation(
        "merge-from-base",
        GIT_ACTION_ICONS.mergeFromBase,
        handlers.mergeFromBase,
      ),
    };
  }, [actionsDisabled, handlers, isBusy, prIcon, pushIcon, statuses]);

  const actions = useMemo<GitActions>(() => {
    const presentation = getForgePresentation(forge);
    return buildGitActions({
      ...readCheckoutFacts(gitStatus),
      isGit,
      githubFeaturesEnabled,
      forgeBrandLabel: presentation.brandLabel,
      forgeChangeRequestNoun: presentation.changeRequestAbbrev,
      changeRequestContext: presentation.changeRequestContext,
      githubAutoMergeActionsEnabled,
      supportsRemoteOps,
      ...readPullRequestFacts(prStatus),
      baseRefAvailable: Boolean(baseRef),
      baseRefLabel,
      shipDefault,
      runtime,
    });
  }, [
    baseRef,
    baseRefLabel,
    forge,
    gitStatus,
    githubAutoMergeActionsEnabled,
    githubFeaturesEnabled,
    isGit,
    prStatus,
    runtime,
    shipDefault,
    supportsRemoteOps,
  ]);

  const abbreviation = getForgePresentation(forge).changeRequestAbbrev;
  const watchTarget = useMemo(
    () =>
      workspaceId && prStatus?.state === "open" && !prStatus.isMerged
        ? { serverId, workspaceId, url: prStatus.url, title: prStatus.title, abbreviation }
        : null,
    [abbreviation, prStatus, serverId, workspaceId],
  );
  const { dialog: watchDialog, open: openWatch } = usePrWatchSetup(watchTarget);
  const gitActions = useMemo(() => {
    if (!openWatch) return actions;
    const label = t("workspace.git.pr.watch.action", { abbreviation }) + "…";
    const watch: GitAction = {
      id: "watch-pr",
      label,
      pendingLabel: label,
      successLabel: label,
      disabled: actionsDisabled,
      status: "idle",
      icon: prIcon,
      startsGroup: false,
      handler: openWatch,
    };
    const index = actions.secondary.findIndex((action) => action.id === "view-pr");
    const secondary = [...actions.secondary];
    secondary.splice(index < 0 ? secondary.length : index + 1, 0, watch);
    return { ...actions, secondary };
  }, [abbreviation, actions, actionsDisabled, openWatch, prIcon, t]);
  return { gitActions, isGit, watchDialog };
}
