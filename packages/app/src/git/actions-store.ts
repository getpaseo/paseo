import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { CheckoutPrCreateResponse, CheckoutPrMergeMethod } from "@getpaseo/protocol/messages";
import { create } from "zustand";
import { queryClient as appQueryClient } from "@/data/query-client";
import { useSessionStore } from "@/stores/session-store";
import { invalidateCheckoutGitQueriesForClient } from "@/git/query-keys";
import { i18n } from "@/i18n/i18next";
import { generateMessageId } from "@/types/stream";
import { normalizeWorkspacePath } from "@/utils/workspace-identity";

const SUCCESS_DISPLAY_MS = 1000;

export type CheckoutGitActionStatus = "idle" | "pending" | "success";

export type CheckoutGitAsyncActionId =
  | "commit"
  | "commit-and-push"
  | "commit-push-and-create-pr"
  | "fetch"
  | "pull"
  | "pull-rebase"
  | "push"
  | "force-push"
  | "sync"
  | "refresh"
  | "create-pr"
  | "merge-pr-squash"
  | "merge-pr-merge"
  | "merge-pr-rebase"
  | "enable-pr-auto-merge-squash"
  | "enable-pr-auto-merge-merge"
  | "enable-pr-auto-merge-rebase"
  | "disable-pr-auto-merge"
  | "merge-branch"
  | "merge-from-base"
  | "discard-changes";

/** A Git operation the host reported as failed, with what Git printed while failing. */
export class GitOperationError extends Error {
  readonly output: string | undefined;

  constructor(message: string, output?: string) {
    super(message);
    this.name = "GitOperationError";
    this.output = output;
  }
}

interface GitPayload {
  error?: { message: string; output?: string } | null;
}

type GitStep = (client: DaemonClient, cwd: string) => Promise<GitPayload>;

const commitChanges: GitStep = (client, cwd) => client.checkoutCommit(cwd, { addAll: true });
const pushBranch: GitStep = (client, cwd) => client.checkoutPush(cwd);
const createPullRequest: GitStep = (client, cwd) => client.checkoutPrCreate(cwd, {});

function throwOnGitError(payload: GitPayload) {
  if (payload.error) {
    throw new GitOperationError(payload.error.message, payload.error.output);
  }
}

type CheckoutKey = string;
type StatusMap = Partial<Record<CheckoutGitAsyncActionId, CheckoutGitActionStatus>>;
const NO_STATUSES: StatusMap = {};

function checkoutKey(serverId: string, cwd: string): CheckoutKey {
  return `${serverId}::${normalizeWorkspacePath(cwd) ?? cwd}`;
}

function resolveClient(serverId: string) {
  const session = useSessionStore.getState().sessions[serverId];
  const client = session?.client ?? null;
  if (!client) {
    throw new Error(i18n.t("common.errors.daemonClientUnavailable"));
  }
  return client;
}

type AutoMergeActionsRpc = "forge" | "github";

function resolveAutoMergeActionsRpc(serverId: string): AutoMergeActionsRpc {
  const session = useSessionStore.getState().sessions[serverId];
  if (session?.serverInfo?.features?.checkoutForgeSetAutoMerge === true) {
    return "forge";
  }
  // COMPAT(githubAutoMergeRpc): use the legacy GitHub RPC with daemons that
  // predate checkout.forge.set_auto_merge.*. Remove after 2027-01-17 once the
  // supported daemon floor is >= v0.2.0.
  if (session?.serverInfo?.features?.checkoutGithubSetAutoMerge === true) {
    return "github";
  }
  throw new Error("Update the host to use auto-merge actions.");
}

function setStatus(
  key: CheckoutKey,
  actionId: CheckoutGitAsyncActionId,
  status: CheckoutGitActionStatus,
) {
  useCheckoutGitActionsStore.setState((state) => {
    const current = state.statusByCheckout[key]?.[actionId] ?? "idle";
    if (current === status) {
      return state;
    }
    return {
      ...state,
      statusByCheckout: {
        ...state.statusByCheckout,
        [key]: {
          ...state.statusByCheckout[key],
          [actionId]: status,
        },
      },
    };
  });
}

function invalidateCheckoutGitQueries(serverId: string, cwd: string) {
  return invalidateCheckoutGitQueriesForClient(appQueryClient, { serverId, cwd });
}

const successTimers = new Map<string, ReturnType<typeof setTimeout>>();
// One operation runs per checkout at a time, because Git locks the index and each operation
// decides from the state the previous one left.
const inFlight = new Map<string, { actionId: CheckoutGitAsyncActionId; promise: Promise<void> }>();

/** Whether an action takes the checkout's one turn. Refresh only reads, so it has its own. */
function holdsCheckout(actionId: CheckoutGitAsyncActionId): boolean {
  return actionId !== "refresh";
}

function inFlightSlot(key: CheckoutKey, actionId: CheckoutGitAsyncActionId): string {
  return holdsCheckout(actionId) ? key : `${key}::${actionId}`;
}

interface CheckoutGitActionsStoreState {
  statusByCheckout: Record<CheckoutKey, StatusMap>;
  prWorkflowByCheckout: Record<CheckoutKey, boolean>;
  isPrWorkflowPending: (params: { serverId: string; cwd: string }) => boolean;
  acquirePrWorkflow: (params: { serverId: string; cwd: string }) => (() => void) | null;

  getStatus: (params: {
    serverId: string;
    cwd: string;
    actionId: CheckoutGitAsyncActionId;
  }) => CheckoutGitActionStatus;
  /** The status of every action that has run on this checkout; absent ones are idle. */
  getStatuses: (params: { serverId: string; cwd: string }) => StatusMap;
  /** Whether an operation is changing this checkout or its remote. */
  isBusy: (params: { serverId: string; cwd: string }) => boolean;

  commit: (params: { serverId: string; cwd: string }) => Promise<void>;
  commitAndPush: (params: { serverId: string; cwd: string }) => Promise<void>;
  commitPushAndCreatePr: (params: { serverId: string; cwd: string }) => Promise<void>;
  fetch: (params: { serverId: string; cwd: string }) => Promise<void>;
  pull: (params: { serverId: string; cwd: string }) => Promise<void>;
  pullRebase: (params: { serverId: string; cwd: string }) => Promise<void>;
  push: (params: { serverId: string; cwd: string }) => Promise<void>;
  forcePush: (params: { serverId: string; cwd: string }) => Promise<void>;
  sync: (params: { serverId: string; cwd: string }) => Promise<void>;
  refresh: (params: { serverId: string; cwd: string }) => Promise<void>;
  preparePr: (params: {
    commitFirst?: boolean;
    serverId: string;
    cwd: string;
  }) => Promise<NonNullable<CheckoutPrCreateResponse["payload"]["proposal"]>>;
  createPr: (params: {
    serverId: string;
    cwd: string;
    proposalId?: string;
    issueLinks?: Array<{ number: number; relation: "reference" | "close" }>;
  }) => Promise<void>;
  mergePr: (params: {
    serverId: string;
    cwd: string;
    method: CheckoutPrMergeMethod;
  }) => Promise<void>;
  enablePrAutoMerge: (params: {
    serverId: string;
    cwd: string;
    method: CheckoutPrMergeMethod;
  }) => Promise<void>;
  disablePrAutoMerge: (params: { serverId: string; cwd: string }) => Promise<void>;
  mergeBranch: (params: { serverId: string; cwd: string; baseRef: string }) => Promise<void>;
  mergeFromBase: (params: { serverId: string; cwd: string; baseRef: string }) => Promise<void>;
  discardChanges: (params: { serverId: string; cwd: string; paths: string[] }) => Promise<void>;
}

async function runCheckoutAction({
  serverId,
  cwd,
  actionId,
  run,
}: {
  serverId: string;
  cwd: string;
  actionId: CheckoutGitAsyncActionId;
  run: () => Promise<void>;
}): Promise<void> {
  const key = checkoutKey(serverId, cwd);
  const slot = inFlightSlot(key, actionId);
  const timerKey = `${key}::${actionId}`;

  const running = inFlight.get(slot);
  if (running) {
    if (running.actionId !== actionId) {
      throw new Error(i18n.t("workspace.git.actions.unavailable.busy"));
    }
    await running.promise;
    return;
  }

  const prevTimer = successTimers.get(timerKey);
  if (prevTimer) {
    clearTimeout(prevTimer);
    successTimers.delete(timerKey);
  }

  setStatus(key, actionId, "pending");

  const promise = (async () => {
    try {
      try {
        await run();
      } finally {
        // A failed operation can leave the checkout changed, such as a commit whose push failed.
        await invalidateCheckoutGitQueries(serverId, cwd);
      }
      setStatus(key, actionId, "success");
      const timer = setTimeout(() => {
        setStatus(key, actionId, "idle");
        successTimers.delete(timerKey);
      }, SUCCESS_DISPLAY_MS);
      successTimers.set(timerKey, timer);
    } catch (error) {
      setStatus(key, actionId, "idle");
      throw error;
    } finally {
      inFlight.delete(slot);
    }
  })();

  inFlight.set(slot, { actionId, promise });
  await promise;
}

async function readCurrentBranch(serverId: string, cwd: string): Promise<string | null> {
  const client = resolveClient(serverId);
  // The host answers status from its last read, which can predate a switch made in a terminal.
  throwOnGitError(await client.checkoutRefresh(cwd));
  // A request ID of its own keeps the client from answering with a status it asked for earlier.
  const status = await client.getCheckoutStatus(cwd, { requestId: generateMessageId() });
  throwOnGitError(status);
  return status.currentBranch;
}

/** Runs the steps in order and stops at the first that fails. Finished steps stay done. */
function runGitSteps(
  params: { serverId: string; cwd: string },
  actionId: CheckoutGitAsyncActionId,
  steps: readonly GitStep[],
): Promise<void> {
  const { serverId, cwd } = params;
  return runCheckoutAction({
    serverId,
    cwd,
    actionId,
    run: async () => {
      // The host runs each step on whatever is checked out when it arrives, so a chain ends
      // once the branch it started on is no longer the current one.
      const startBranch = steps.length > 1 ? await readCurrentBranch(serverId, cwd) : null;
      for (const [index, step] of steps.entries()) {
        if (index > 0 && (await readCurrentBranch(serverId, cwd)) !== startBranch) {
          throw new Error(i18n.t("workspace.git.actions.unavailable.branchChanged"));
        }
        throwOnGitError(await step(resolveClient(serverId), cwd));
      }
    },
  });
}

export const useCheckoutGitActionsStore = create<CheckoutGitActionsStoreState>()((set, get) => ({
  statusByCheckout: {},
  prWorkflowByCheckout: {},
  isPrWorkflowPending: ({ serverId, cwd }) =>
    get().prWorkflowByCheckout[checkoutKey(serverId, cwd)] === true,
  acquirePrWorkflow: ({ serverId, cwd }) => {
    const key = checkoutKey(serverId, cwd);
    if (get().prWorkflowByCheckout[key]) return null;
    set((state) => ({ prWorkflowByCheckout: { ...state.prWorkflowByCheckout, [key]: true } }));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      set((state) => ({ prWorkflowByCheckout: { ...state.prWorkflowByCheckout, [key]: false } }));
    };
  },

  getStatus: ({ serverId, cwd, actionId }) => {
    const key = checkoutKey(serverId, cwd);
    return get().statusByCheckout[key]?.[actionId] ?? "idle";
  },

  getStatuses: ({ serverId, cwd }) =>
    get().statusByCheckout[checkoutKey(serverId, cwd)] ?? NO_STATUSES,

  isBusy: (params) => {
    if (get().isPrWorkflowPending(params)) return true;
    const statuses = get().getStatuses(params);
    const actionIds = Object.keys(statuses) as CheckoutGitAsyncActionId[];
    return actionIds.some(
      (actionId) => holdsCheckout(actionId) && statuses[actionId] === "pending",
    );
  },

  commit: (params) => runGitSteps(params, "commit", [commitChanges]),

  commitAndPush: (params) => runGitSteps(params, "commit-and-push", [commitChanges, pushBranch]),

  commitPushAndCreatePr: (params) =>
    runGitSteps(params, "commit-push-and-create-pr", [
      commitChanges,
      pushBranch,
      createPullRequest,
    ]),

  fetch: (params) => runGitSteps(params, "fetch", [(client, cwd) => client.checkoutFetch(cwd)]),

  preparePr: async ({ serverId, cwd, commitFirst }) => {
    if (commitFirst) {
      const branch = await readCurrentBranch(serverId, cwd);
      await get().commit({ serverId, cwd });
      if ((await readCurrentBranch(serverId, cwd)) !== branch) {
        throw new Error(i18n.t("workspace.git.actions.unavailable.branchChanged"));
      }
    }
    const client = resolveClient(serverId);
    const payload = await client.checkoutPrCreate(cwd, { previewOnly: true });
    throwOnGitError(payload);
    if (!payload.proposal) throw new Error("The host did not return a PR preview");
    return payload.proposal;
  },

  createPr: async ({ serverId, cwd, proposalId, issueLinks }) => {
    await runCheckoutAction({
      serverId,
      cwd,
      actionId: "create-pr",
      run: async () => {
        const client = resolveClient(serverId);
        const payload = await client.checkoutPrCreate(cwd, { proposalId, issueLinks });
        throwOnGitError(payload);
      },
    });
  },
  pull: (params) => runGitSteps(params, "pull", [(client, cwd) => client.checkoutPull(cwd)]),

  pullRebase: (params) =>
    runGitSteps(params, "pull-rebase", [
      (client, cwd) => client.checkoutPull(cwd, undefined, { rebase: true }),
    ]),

  push: (params) => runGitSteps(params, "push", [pushBranch]),

  forcePush: (params) =>
    runGitSteps(params, "force-push", [
      (client, cwd) => client.checkoutPush(cwd, undefined, { forceWithLease: true }),
    ]),

  sync: (params) => runGitSteps(params, "sync", [(client, cwd) => client.checkoutSync(cwd)]),

  refresh: (params) =>
    runGitSteps(params, "refresh", [(client, cwd) => client.checkoutRefresh(cwd)]),

  mergePr: async ({ serverId, cwd, method }) => {
    await runCheckoutAction({
      serverId,
      cwd,
      actionId: `merge-pr-${method}`,
      run: async () => {
        const client = resolveClient(serverId);
        const payload = await client.checkoutPrMerge(cwd, { method });
        throwOnGitError(payload);
      },
    });
  },

  enablePrAutoMerge: async ({ serverId, cwd, method }) => {
    const rpc = resolveAutoMergeActionsRpc(serverId);
    await runCheckoutAction({
      serverId,
      cwd,
      actionId: `enable-pr-auto-merge-${method}`,
      run: async () => {
        const client = resolveClient(serverId);
        // COMPAT(githubAutoMergeRpc): use the legacy GitHub RPC with daemons
        // that predate checkout.forge.set_auto_merge.*. Remove after 2027-01-17
        // once the supported daemon floor is >= v0.2.0.
        const payload =
          rpc === "forge"
            ? await client.checkoutForgeSetAutoMerge(cwd, { enabled: true, method })
            : await client.checkoutGithubSetAutoMerge(cwd, { enabled: true, method });
        throwOnGitError(payload);
      },
    });
  },

  disablePrAutoMerge: async ({ serverId, cwd }) => {
    const rpc = resolveAutoMergeActionsRpc(serverId);
    await runCheckoutAction({
      serverId,
      cwd,
      actionId: "disable-pr-auto-merge",
      run: async () => {
        const client = resolveClient(serverId);
        // COMPAT(githubAutoMergeRpc): use the legacy GitHub RPC with daemons
        // that predate checkout.forge.set_auto_merge.*. Remove after 2027-01-17
        // once the supported daemon floor is >= v0.2.0.
        const payload =
          rpc === "forge"
            ? await client.checkoutForgeSetAutoMerge(cwd, { enabled: false })
            : await client.checkoutGithubSetAutoMerge(cwd, { enabled: false });
        throwOnGitError(payload);
      },
    });
  },

  mergeBranch: async ({ serverId, cwd, baseRef }) => {
    await runCheckoutAction({
      serverId,
      cwd,
      actionId: "merge-branch",
      run: async () => {
        const client = resolveClient(serverId);
        const payload = await client.checkoutMerge(cwd, {
          baseRef,
          strategy: "merge",
          requireCleanTarget: true,
        });
        throwOnGitError(payload);
      },
    });
  },

  mergeFromBase: async ({ serverId, cwd, baseRef }) => {
    await runCheckoutAction({
      serverId,
      cwd,
      actionId: "merge-from-base",
      run: async () => {
        const client = resolveClient(serverId);
        const payload = await client.checkoutMergeFromBase(cwd, {
          baseRef,
          requireCleanTarget: true,
        });
        throwOnGitError(payload);
      },
    });
  },

  discardChanges: async ({ serverId, cwd, paths }) => {
    await runCheckoutAction({
      serverId,
      cwd,
      actionId: "discard-changes",
      run: async () => {
        const client = resolveClient(serverId);
        const payload = await client.checkoutDiscardChanges(cwd, { paths });
        if (!payload.success) {
          throw new GitOperationError(
            payload.error?.message ?? i18n.t("workspace.fileActions.confirmRevert.failed"),
            payload.error?.output,
          );
        }
      },
    });
  },
}));

export function __resetCheckoutGitActionsStoreForTests() {
  for (const timer of successTimers.values()) {
    clearTimeout(timer);
  }
  successTimers.clear();
  inFlight.clear();
  useCheckoutGitActionsStore.setState({ statusByCheckout: {}, prWorkflowByCheckout: {} });
}
