import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { queryClient as appQueryClient } from "@/data/query-client";
import { useSessionStore } from "@/stores/session-store";
import {
  __resetCheckoutGitActionsStoreForTests,
  GitOperationError,
  useCheckoutGitActionsStore,
  type CheckoutGitAsyncActionId,
} from "@/git/actions-store";
import { checkoutStatusQueryKey } from "@/git/query-keys";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("checkout-git-actions-store", () => {
  const serverId = "server-1";
  const cwd = "/tmp/repo/worktrees/feature";

  beforeEach(() => {
    vi.useFakeTimers();
    __resetCheckoutGitActionsStoreForTests();
    appQueryClient.clear();
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetCheckoutGitActionsStoreForTests();
    appQueryClient.clear();
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
  });

  it("commits without pushing before approval in the combined PR workflow", async () => {
    const client = {
      checkoutRefresh: vi.fn(async () => ({})),
      getCheckoutStatus: vi.fn(async () => ({ currentBranch: "feature" })),
      checkoutCommit: vi.fn(async () => ({})),
      checkoutPush: vi.fn(),
      checkoutPrCreate: vi.fn(async () => ({ proposal: { id: "preview" } })),
    };
    useSessionStore.setState((state) => ({
      ...state,
      sessions: { [serverId]: { client } as unknown as (typeof state.sessions)[string] },
    }));
    const store = useCheckoutGitActionsStore.getState();
    const proposal = await store.preparePr({ serverId, cwd, commitFirst: true });
    expect(client.checkoutCommit).toHaveBeenCalledOnce();
    expect(client.checkoutPush).not.toHaveBeenCalled();
    expect(client.checkoutPrCreate).toHaveBeenCalledExactlyOnceWith(cwd, { previewOnly: true });
    await store.createPr({ serverId, cwd, proposalId: proposal.id, issueLinks: [] });
    expect(client.checkoutPrCreate).toHaveBeenLastCalledWith(cwd, {
      proposalId: "preview",
      issueLinks: [],
    });
  });

  it("shares pending state per checkout and de-dupes in-flight calls", async () => {
    const deferred = createDeferred<unknown>();
    const client = {
      checkoutCommit: vi.fn(() => deferred.promise),
    };

    useSessionStore.setState((state) => ({
      ...state,
      sessions: {
        ...state.sessions,
        [serverId]: { client } as unknown as (typeof state.sessions)[string],
      },
    }));

    const store = useCheckoutGitActionsStore.getState();

    const first = store.commit({ serverId, cwd });
    const second = store.commit({ serverId, cwd });

    expect(store.getStatus({ serverId, cwd, actionId: "commit" })).toBe("pending");

    deferred.resolve({});
    await Promise.all([first, second]);

    expect(store.getStatus({ serverId, cwd, actionId: "commit" })).toBe("success");

    vi.advanceTimersByTime(1000);
    expect(store.getStatus({ serverId, cwd, actionId: "commit" })).toBe("idle");
  });

  it("shares pending state and de-dupes in-flight calls across Windows path spellings", async () => {
    const deferred = createDeferred<unknown>();
    const client = {
      checkoutRefresh: vi.fn(() => deferred.promise),
    };

    useSessionStore.setState((state) => ({
      ...state,
      sessions: {
        ...state.sessions,
        [serverId]: { client } as unknown as (typeof state.sessions)[string],
      },
    }));

    const store = useCheckoutGitActionsStore.getState();
    const first = store.refresh({ serverId, cwd: "f:\\repo" });
    const second = store.refresh({ serverId, cwd: "F:/repo/" });

    expect(store.getStatus({ serverId, cwd: "F:/repo", actionId: "refresh" })).toBe("pending");
    expect(client.checkoutRefresh).toHaveBeenCalledTimes(1);

    deferred.resolve({});
    await Promise.all([first, second]);

    expect(store.getStatus({ serverId, cwd: "F:\\repo\\", actionId: "refresh" })).toBe("success");
  });

  function connect(client: Record<string, unknown>) {
    useSessionStore.setState((state) => ({
      ...state,
      sessions: {
        ...state.sessions,
        [serverId]: { client } as unknown as (typeof state.sessions)[string],
      },
    }));
  }

  function statusOf(actionId: CheckoutGitAsyncActionId) {
    return useCheckoutGitActionsStore.getState().getStatus({ serverId, cwd, actionId });
  }

  it("runs each remote operation with the options that name it", async () => {
    const client = {
      checkoutFetch: vi.fn(async () => ({})),
      checkoutSync: vi.fn(async () => ({})),
      checkoutPull: vi.fn(async () => ({})),
      checkoutPush: vi.fn(async () => ({})),
    };
    connect(client);
    const store = useCheckoutGitActionsStore.getState();

    await store.fetch({ serverId, cwd });
    await store.sync({ serverId, cwd });
    await store.pullRebase({ serverId, cwd });
    await store.forcePush({ serverId, cwd });

    expect(client.checkoutFetch).toHaveBeenCalledWith(cwd);
    expect(client.checkoutSync).toHaveBeenCalledWith(cwd);
    expect(client.checkoutPull).toHaveBeenCalledWith(cwd, undefined, { rebase: true });
    expect(client.checkoutPush).toHaveBeenCalledWith(cwd, undefined, { forceWithLease: true });
  });

  /**
   * A checkout behind a host that answers status from its last read, as the daemon does until a
   * refresh or its file watcher catches up with a switch made in a terminal.
   */
  function checkoutOn(branch: string) {
    let head = branch;
    let lastRead = branch;
    return {
      switchTo(next: string) {
        head = next;
      },
      reads: {
        checkoutRefresh: vi.fn(async () => {
          lastRead = head;
          return { success: true, error: null };
        }),
        getCheckoutStatus: vi.fn(async () => ({ currentBranch: lastRead, error: null })),
      },
    };
  }

  it("stops a chain before the push when the branch changed after the commit", async () => {
    const checkout = checkoutOn("feature");
    const client = {
      ...checkout.reads,
      checkoutCommit: vi.fn(async () => {
        checkout.switchTo("main");
        return {};
      }),
      checkoutPush: vi.fn(async () => ({})),
    };
    connect(client);

    await expect(
      useCheckoutGitActionsStore.getState().commitAndPush({ serverId, cwd }),
    ).rejects.toThrow("The checked-out branch changed, so the remaining steps did not run.");

    expect(client.checkoutCommit).toHaveBeenCalledTimes(1);
    expect(client.checkoutPush).not.toHaveBeenCalled();
  });

  it("does not open a pull request for a branch switched to during the push", async () => {
    const checkout = checkoutOn("feature");
    const client = {
      ...checkout.reads,
      checkoutCommit: vi.fn(async () => ({})),
      checkoutPush: vi.fn(async () => {
        checkout.switchTo("main");
        return {};
      }),
      checkoutPrCreate: vi.fn(async () => ({})),
    };
    connect(client);

    await expect(
      useCheckoutGitActionsStore.getState().commitPushAndCreatePr({ serverId, cwd }),
    ).rejects.toThrow("The checked-out branch changed");

    expect(client.checkoutPush).toHaveBeenCalledTimes(1);
    expect(client.checkoutPrCreate).not.toHaveBeenCalled();
  });

  it("commits, pushes, then opens the pull request", async () => {
    const order: string[] = [];
    const step = (name: string) =>
      vi.fn(async () => {
        order.push(name);
        return {};
      });
    connect({
      ...checkoutOn("feature").reads,
      checkoutCommit: step("commit"),
      checkoutPush: step("push"),
      checkoutPrCreate: step("create-pr"),
    });

    await useCheckoutGitActionsStore.getState().commitPushAndCreatePr({ serverId, cwd });

    expect(order).toEqual(["commit", "push", "create-pr"]);
    expect(statusOf("commit-push-and-create-pr")).toBe("success");
  });

  it("stops at the failed step, keeps the earlier ones, and reports Git's output", async () => {
    const client = {
      ...checkoutOn("feature").reads,
      checkoutCommit: vi.fn(async () => ({})),
      checkoutPush: vi.fn(async () => ({
        error: { message: "Push rejected.", output: "! [rejected] feature -> feature" },
      })),
      checkoutPrCreate: vi.fn(async () => ({})),
    };
    connect(client);
    const statusKey = checkoutStatusQueryKey(serverId, cwd);
    appQueryClient.setQueryData(statusKey, {});

    const failure = await useCheckoutGitActionsStore
      .getState()
      .commitPushAndCreatePr({ serverId, cwd })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GitOperationError);
    expect(failure).toMatchObject({
      message: "Push rejected.",
      output: "! [rejected] feature -> feature",
    });
    expect(client.checkoutCommit).toHaveBeenCalledTimes(1);
    expect(client.checkoutPrCreate).not.toHaveBeenCalled();
    expect(statusOf("commit-push-and-create-pr")).toBe("idle");
    // The commit happened, so the checkout has to be read again.
    expect(appQueryClient.getQueryState(statusKey)?.isInvalidated).toBe(true);
  });

  it("does not push when the commit of Commit & Push fails", async () => {
    const client = {
      ...checkoutOn("feature").reads,
      checkoutCommit: vi.fn(async () => ({ error: { message: "hook failed" } })),
      checkoutPush: vi.fn(async () => ({})),
    };
    connect(client);

    await expect(
      useCheckoutGitActionsStore.getState().commitAndPush({ serverId, cwd }),
    ).rejects.toThrow("hook failed");

    expect(client.checkoutPush).not.toHaveBeenCalled();
  });

  it("refuses a second Git operation on a checkout until the first one ends", async () => {
    const commit = createDeferred<unknown>();
    const client = {
      ...checkoutOn("feature").reads,
      checkoutCommit: vi.fn(() => commit.promise),
      checkoutPush: vi.fn(async () => ({})),
      checkoutRefresh: vi.fn(async () => ({})),
    };
    connect(client);
    const store = useCheckoutGitActionsStore.getState();

    const running = store.commitAndPush({ serverId, cwd });

    expect(store.isBusy({ serverId, cwd })).toBe(true);
    await expect(store.push({ serverId, cwd })).rejects.toThrow(
      "Another Git operation is still running.",
    );
    expect(client.checkoutPush).not.toHaveBeenCalled();
    // Reading the checkout again changes nothing, and another checkout has its own turn.
    await store.refresh({ serverId, cwd });
    await store.push({ serverId, cwd: "/tmp/repo/worktrees/other" });

    commit.resolve({});
    await running;

    expect(store.isBusy({ serverId, cwd })).toBe(false);
    await store.push({ serverId, cwd });
  });

  it("refreshes git and GitHub state and reports success", async () => {
    const client = {
      checkoutRefresh: vi.fn(async () => ({ success: true, error: null })),
    };
    useSessionStore.setState((state) => ({
      ...state,
      sessions: {
        ...state.sessions,
        [serverId]: { client } as unknown as (typeof state.sessions)[string],
      },
    }));

    await useCheckoutGitActionsStore.getState().refresh({ serverId, cwd });

    expect(client.checkoutRefresh).toHaveBeenCalledWith(cwd);
    expect(
      useCheckoutGitActionsStore.getState().getStatus({ serverId, cwd, actionId: "refresh" }),
    ).toBe("success");
  });

  it("previews a PR before submitting only approved issue links", async () => {
    const proposal = {
      id: "proposal-1",
      title: "Fix retry failure",
      body: "Retries transient errors.",
      draft: true,
      issues: [{ number: 7, title: "Retry failure", url: "https://example.com/issues/7" }],
    };
    const checkoutPrCreate = vi
      .fn()
      .mockResolvedValueOnce({ proposal, error: null })
      .mockResolvedValueOnce({ url: "https://example.com/pull/1", number: 1, error: null });
    useSessionStore.setState((state) => ({
      ...state,
      sessions: {
        ...state.sessions,
        [serverId]: { client: { checkoutPrCreate } } as unknown as (typeof state.sessions)[string],
      },
    }));
    const store = useCheckoutGitActionsStore.getState();

    await expect(store.preparePr({ serverId, cwd })).resolves.toEqual(proposal);
    expect(checkoutPrCreate).toHaveBeenNthCalledWith(1, cwd, { previewOnly: true });
    expect(store.getStatus({ serverId, cwd, actionId: "create-pr" })).toBe("idle");

    await store.createPr({
      serverId,
      cwd,
      proposalId: proposal.id,
      issueLinks: [{ number: 7, relation: "close" }],
    });
    expect(checkoutPrCreate).toHaveBeenNthCalledWith(2, cwd, {
      proposalId: "proposal-1",
      issueLinks: [{ number: 7, relation: "close" }],
    });
    expect(store.getStatus({ serverId, cwd, actionId: "create-pr" })).toBe("success");
  });

  it("shares the PR workflow lock across entry points through generation and approval", async () => {
    const generation = createDeferred<unknown>();
    const checkoutPrCreate = vi.fn(() => generation.promise);
    useSessionStore.setState((state) => ({
      ...state,
      sessions: {
        ...state.sessions,
        [serverId]: { client: { checkoutPrCreate } } as unknown as (typeof state.sessions)[string],
      },
    }));
    const toolbar = useCheckoutGitActionsStore.getState();
    const release = toolbar.acquirePrWorkflow({ serverId, cwd });
    expect(typeof release).toBe("function");
    if (!release) throw new Error("Expected toolbar to acquire the workflow");
    const preview = toolbar.preparePr({ serverId, cwd });
    const commandCenter = useCheckoutGitActionsStore.getState();
    expect(commandCenter.isPrWorkflowPending({ serverId, cwd })).toBe(true);
    expect(commandCenter.acquirePrWorkflow({ serverId, cwd })).toBeNull();
    generation.resolve({ error: null, proposal: { id: "preview" } });
    await preview;
    // Generation is done, but the approval dialog still owns the workflow.
    expect(commandCenter.isPrWorkflowPending({ serverId, cwd })).toBe(true);
    expect(commandCenter.acquirePrWorkflow({ serverId, cwd })).toBeNull();
    expect(checkoutPrCreate).toHaveBeenCalledTimes(1);
    release();
    expect(toolbar.isPrWorkflowPending({ serverId, cwd })).toBe(false);
    const nextRelease = commandCenter.acquirePrWorkflow({ serverId, cwd });
    expect(typeof nextRelease).toBe("function");
    release();
    expect(toolbar.isPrWorkflowPending({ serverId, cwd })).toBe(true);
    nextRelease?.();
    expect(toolbar.isPrWorkflowPending({ serverId, cwd })).toBe(false);
  });

  it("does not lock another checkout or host during PR approval", () => {
    const store = useCheckoutGitActionsStore.getState();
    const release = store.acquirePrWorkflow({ serverId, cwd });
    expect(store.isPrWorkflowPending({ serverId, cwd: "/other" })).toBe(false);
    expect(store.isPrWorkflowPending({ serverId: "other-host", cwd })).toBe(false);
    release?.();
  });

  it("surfaces a refresh error and returns to idle", async () => {
    const client = {
      checkoutRefresh: vi.fn(async () => ({ error: { message: "not a git repository" } })),
    };
    useSessionStore.setState((state) => ({
      ...state,
      sessions: {
        ...state.sessions,
        [serverId]: { client } as unknown as (typeof state.sessions)[string],
      },
    }));

    await expect(useCheckoutGitActionsStore.getState().refresh({ serverId, cwd })).rejects.toThrow(
      "not a git repository",
    );
    expect(
      useCheckoutGitActionsStore.getState().getStatus({ serverId, cwd, actionId: "refresh" }),
    ).toBe("idle");
  });

  it("discards selected paths through the shared checkout action workflow", async () => {
    const checkoutDiscardChanges = vi.fn(async () => ({ success: true, error: null }));
    const client = { checkoutDiscardChanges };
    useSessionStore.setState((state) => ({
      ...state,
      sessions: {
        ...state.sessions,
        [serverId]: { client } as unknown as (typeof state.sessions)[string],
      },
    }));

    await useCheckoutGitActionsStore
      .getState()
      .discardChanges({ serverId, cwd, paths: ["renamed.ts", "original.ts"] });

    expect(checkoutDiscardChanges).toHaveBeenCalledWith(cwd, {
      paths: ["renamed.ts", "original.ts"],
    });
    expect(
      useCheckoutGitActionsStore
        .getState()
        .getStatus({ serverId, cwd, actionId: "discard-changes" }),
    ).toBe("success");
  });

  for (const rpc of [
    {
      label: "forge",
      method: "checkoutForgeSetAutoMerge",
      feature: "checkoutForgeSetAutoMerge",
    },
    {
      label: "legacy GitHub",
      method: "checkoutGithubSetAutoMerge",
      feature: "checkoutGithubSetAutoMerge",
    },
  ] as const) {
    it(`enables PR auto-merge through the ${rpc.label} RPC`, async () => {
      const setAutoMerge = vi.fn(async () => ({
        enabled: true,
        success: true,
        error: null,
      }));
      const client = { [rpc.method]: setAutoMerge };
      useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient);
      useSessionStore.getState().updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: null,
        features: { [rpc.feature]: true },
      });

      await useCheckoutGitActionsStore
        .getState()
        .enablePrAutoMerge({ serverId, cwd, method: "squash" });

      expect(setAutoMerge).toHaveBeenCalledWith(cwd, {
        enabled: true,
        method: "squash",
      });
      expect(
        useCheckoutGitActionsStore
          .getState()
          .getStatus({ serverId, cwd, actionId: "enable-pr-auto-merge-squash" }),
      ).toBe("success");
    });

    it(`disables PR auto-merge through the ${rpc.label} RPC`, async () => {
      const setAutoMerge = vi.fn(async () => ({
        enabled: false,
        success: true,
        error: null,
      }));
      const client = { [rpc.method]: setAutoMerge };
      useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient);
      useSessionStore.getState().updateSessionServerInfo(serverId, {
        serverId,
        hostname: null,
        version: null,
        features: { [rpc.feature]: true },
      });

      await useCheckoutGitActionsStore.getState().disablePrAutoMerge({ serverId, cwd });

      expect(setAutoMerge).toHaveBeenCalledWith(cwd, { enabled: false });
      expect(
        useCheckoutGitActionsStore
          .getState()
          .getStatus({ serverId, cwd, actionId: "disable-pr-auto-merge" }),
      ).toBe("success");
    });
  }

  it("does not call PR auto-merge RPCs when the daemon lacks the feature flag", async () => {
    const client = {
      checkoutForgeSetAutoMerge: vi.fn(async () => ({
        enabled: true,
        success: true,
        error: null,
      })),
    };
    useSessionStore.getState().initializeSession(serverId, client as unknown as DaemonClient);
    useSessionStore.getState().updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: {},
    });

    await expect(
      useCheckoutGitActionsStore.getState().enablePrAutoMerge({ serverId, cwd, method: "merge" }),
    ).rejects.toThrow("Update the host to use auto-merge actions.");

    expect(client.checkoutForgeSetAutoMerge).not.toHaveBeenCalled();
    expect(
      useCheckoutGitActionsStore
        .getState()
        .getStatus({ serverId, cwd, actionId: "enable-pr-auto-merge-merge" }),
    ).toBe("idle");
  });
});
