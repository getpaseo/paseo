import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { hostQueryOptions } from "@/data/host-query";
import type { CheckoutStatusClient, CheckoutStatusPayload } from "@/git/checkout-status-cache";
import type { HostRuntimeStore } from "@/runtime/host-runtime";
import {
  buildWorkspaceCheckoutStatusQuerySpec,
  createWorkspaceCheckoutStatusFocusTracker,
  type WorkspaceCheckoutStatusQueryInput,
} from "./workspace-checkout-status-query";

function makeStatus(cwd: string, currentBranch: string): CheckoutStatusPayload {
  return {
    cwd,
    isGit: true,
    repoRoot: cwd,
    currentBranch,
    isDirty: false,
    baseRef: "main",
    aheadBehind: { ahead: 0, behind: 0 },
    aheadOfOrigin: 0,
    behindOfOrigin: 0,
    hasRemote: true,
    remoteUrl: "https://github.com/acme/repo.git",
    isPaseoOwnedWorktree: true,
    mainRepoRoot: "/repo",
    error: null,
    requestId: "req-1",
  };
}

function createFakeCheckoutStatusClient(responsesByCwd: Record<string, CheckoutStatusPayload[]>): {
  client: CheckoutStatusClient;
  requestedCwds: string[];
} {
  const queues = new Map(
    Object.entries(responsesByCwd).map(([cwd, responses]) => [cwd, [...responses]]),
  );
  const requestedCwds: string[] = [];
  return {
    requestedCwds,
    client: {
      getCheckoutStatus: async (cwd) => {
        requestedCwds.push(cwd);
        const queue = queues.get(cwd);
        const next = queue?.shift();
        if (!next) {
          throw new Error(`No queued checkout status response for ${cwd}`);
        }
        return next;
      },
    },
  };
}

function makeInput(
  client: CheckoutStatusClient | null,
  overrides: Partial<WorkspaceCheckoutStatusQueryInput> = {},
): WorkspaceCheckoutStatusQueryInput {
  return {
    client,
    isConnected: true,
    isRouteFocused: true,
    normalizedServerId: "srv-1",
    normalizedWorkspaceId: "ws-1",
    workspaceDirectory: "/repo/idle",
    disconnectedMessage: "Host disconnected",
    ...overrides,
  };
}

function makeRuntime(client: CheckoutStatusClient | null, online = true): HostRuntimeStore {
  return {
    getClient: (serverId: string) => (serverId === "srv-1" ? client : null),
    getSnapshot: (serverId: string) =>
      serverId === "srv-1" && online
        ? { connectionStatus: "online" }
        : { connectionStatus: "offline" },
  } as unknown as HostRuntimeStore;
}

function toObserverOptions(
  spec: ReturnType<typeof buildWorkspaceCheckoutStatusQuerySpec>,
  client: CheckoutStatusClient | null,
  online = true,
) {
  return hostQueryOptions(spec, makeRuntime(client, online));
}

function waitForQueryBranch(
  observer: QueryObserver<
    CheckoutStatusPayload,
    Error,
    CheckoutStatusPayload,
    CheckoutStatusPayload,
    ReturnType<typeof buildWorkspaceCheckoutStatusQuerySpec>["queryKey"]
  >,
  expectedBranch: string,
): Promise<CheckoutStatusPayload> {
  const current = observer.getCurrentResult().data;
  if (current?.currentBranch === expectedBranch) {
    return Promise.resolve(current);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(
        new Error(
          `Timed out waiting for branch ${expectedBranch}; last was ${observer.getCurrentResult().data?.currentBranch ?? "undefined"}`,
        ),
      );
    }, 2_000);
    const unsubscribe = observer.subscribe((result) => {
      if (result.data?.currentBranch === expectedBranch) {
        clearTimeout(timer);
        unsubscribe();
        resolve(result.data);
      }
    });
  });
}

describe("workspace checkout status query", () => {
  it("refetches checkout status when a new observer mounts against cached data", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const fake = createFakeCheckoutStatusClient({
      "/repo/idle": [
        makeStatus("/repo/idle", "before-edit"),
        makeStatus("/repo/idle", "after-edit"),
      ],
    });
    const spec = buildWorkspaceCheckoutStatusQuerySpec(makeInput(fake.client));
    const options = toObserverOptions(spec, fake.client);

    const firstObserver = new QueryObserver(queryClient, options);
    const firstUnsubscribe = firstObserver.subscribe(() => {});
    await waitForQueryBranch(firstObserver, "before-edit");
    expect(fake.requestedCwds).toEqual(["/repo/idle"]);
    firstUnsubscribe();

    const secondObserver = new QueryObserver(queryClient, options);
    const secondUnsubscribe = secondObserver.subscribe(() => {});
    await waitForQueryBranch(secondObserver, "after-edit");
    expect(fake.requestedCwds).toEqual(["/repo/idle", "/repo/idle"]);
    secondUnsubscribe();
    queryClient.clear();
  });

  it("refetches when a retained observer regains route focus without double-fetching on mount", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const fake = createFakeCheckoutStatusClient({
      "/repo/retained": [
        makeStatus("/repo/retained", "before-hide"),
        makeStatus("/repo/retained", "after-return"),
      ],
    });

    const focusedSpec = buildWorkspaceCheckoutStatusQuerySpec(
      makeInput(fake.client, { workspaceDirectory: "/repo/retained", isRouteFocused: true }),
    );
    const tracker = createWorkspaceCheckoutStatusFocusTracker(focusedSpec.activeQueryIdentity);
    const observer = new QueryObserver(queryClient, toObserverOptions(focusedSpec, fake.client));
    const unsubscribe = observer.subscribe(() => {});

    expect(tracker.shouldRefetchOnFocusTransition(focusedSpec.activeQueryIdentity)).toBe(false);
    await waitForQueryBranch(observer, "before-hide");
    expect(fake.requestedCwds).toEqual(["/repo/retained"]);

    // Workspace remains retained in the deck while hidden.
    const hiddenSpec = buildWorkspaceCheckoutStatusQuerySpec(
      makeInput(fake.client, { workspaceDirectory: "/repo/retained", isRouteFocused: false }),
    );
    observer.setOptions(toObserverOptions(hiddenSpec, fake.client));
    expect(tracker.shouldRefetchOnFocusTransition(hiddenSpec.activeQueryIdentity)).toBe(false);
    expect(fake.requestedCwds).toEqual(["/repo/retained"]);

    // User switches back to the retained workspace after the daemon demand lease expired.
    observer.setOptions(toObserverOptions(focusedSpec, fake.client));
    expect(tracker.shouldRefetchOnFocusTransition(focusedSpec.activeQueryIdentity)).toBe(true);
    await observer.refetch({ cancelRefetch: false });
    await waitForQueryBranch(observer, "after-return");
    expect(fake.requestedCwds).toEqual(["/repo/retained", "/repo/retained"]);

    unsubscribe();
    queryClient.clear();
  });

  it("deduplicates initial fetch when an unfocused retained observer gains focus for the first time", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const fake = createFakeCheckoutStatusClient({
      "/repo/prefetched": [makeStatus("/repo/prefetched", "initial-branch")],
    });

    const hiddenSpec = buildWorkspaceCheckoutStatusQuerySpec(
      makeInput(fake.client, { workspaceDirectory: "/repo/prefetched", isRouteFocused: false }),
    );
    const tracker = createWorkspaceCheckoutStatusFocusTracker(hiddenSpec.activeQueryIdentity);
    const observer = new QueryObserver(queryClient, toObserverOptions(hiddenSpec, fake.client));
    const unsubscribe = observer.subscribe(() => {});
    expect(fake.requestedCwds).toEqual([]);

    const focusedSpec = buildWorkspaceCheckoutStatusQuerySpec(
      makeInput(fake.client, { workspaceDirectory: "/repo/prefetched", isRouteFocused: true }),
    );
    observer.setOptions(toObserverOptions(focusedSpec, fake.client));
    expect(tracker.shouldRefetchOnFocusTransition(focusedSpec.activeQueryIdentity)).toBe(true);
    await observer.refetch({ cancelRefetch: false });
    await waitForQueryBranch(observer, "initial-branch");
    expect(fake.requestedCwds).toEqual(["/repo/prefetched"]);

    unsubscribe();
    queryClient.clear();
  });

  it("refetches when reconnecting or switching to a different cached workspace directory", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const fake = createFakeCheckoutStatusClient({
      "/repo/a": [makeStatus("/repo/a", "branch-a-1"), makeStatus("/repo/a", "branch-a-2")],
      "/repo/b": [makeStatus("/repo/b", "branch-b-1"), makeStatus("/repo/b", "branch-b-2")],
    });

    // Seed /repo/b in cache as if previously visited.
    const seedSpecB = buildWorkspaceCheckoutStatusQuerySpec(
      makeInput(fake.client, { workspaceDirectory: "/repo/b" }),
    );
    await queryClient.fetchQuery(toObserverOptions(seedSpecB, fake.client));
    expect(fake.requestedCwds).toEqual(["/repo/b"]);

    const specA = buildWorkspaceCheckoutStatusQuerySpec(
      makeInput(fake.client, { workspaceDirectory: "/repo/a" }),
    );
    const tracker = createWorkspaceCheckoutStatusFocusTracker(specA.activeQueryIdentity);
    const observer = new QueryObserver(queryClient, toObserverOptions(specA, fake.client));
    const unsubscribe = observer.subscribe(() => {});
    await waitForQueryBranch(observer, "branch-a-1");

    // Disconnect then reconnect while focused.
    const disconnectedSpecA = buildWorkspaceCheckoutStatusQuerySpec(
      makeInput(fake.client, { workspaceDirectory: "/repo/a", isConnected: false }),
    );
    observer.setOptions(toObserverOptions(disconnectedSpecA, fake.client, false));
    expect(tracker.shouldRefetchOnFocusTransition(disconnectedSpecA.activeQueryIdentity)).toBe(
      false,
    );

    observer.setOptions(toObserverOptions(specA, fake.client));
    expect(tracker.shouldRefetchOnFocusTransition(specA.activeQueryIdentity)).toBe(true);
    await observer.refetch({ cancelRefetch: false });
    await waitForQueryBranch(observer, "branch-a-2");

    // Switch workspace directory to already-cached /repo/b while staying focused.
    observer.setOptions(toObserverOptions(seedSpecB, fake.client));
    expect(tracker.shouldRefetchOnFocusTransition(seedSpecB.activeQueryIdentity)).toBe(true);
    await observer.refetch({ cancelRefetch: false });
    await waitForQueryBranch(observer, "branch-b-2");

    expect(fake.requestedCwds).toEqual(["/repo/b", "/repo/a", "/repo/a", "/repo/b"]);

    unsubscribe();
    queryClient.clear();
  });
});
