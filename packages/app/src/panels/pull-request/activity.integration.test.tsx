/** @vitest-environment jsdom */
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { waitFor } from "@testing-library/dom";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const noop = () => {};
const toastApi = { show: () => noop, error: noop, copied: noop };
const roots: ReturnType<typeof createRoot>[] = [];
function render(children: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(children));
  return {
    rerender: (next: ReactNode) => act(() => root.render(next)),
    unmount: () => act(() => root.unmount()),
  };
}
function cleanup() {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
}

import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { usePullRequestPanelDescriptor } from "./descriptor";
import { useRetainedPullRequestData } from "./data";
import { useWorkspacePullRequestDiscovery } from "./discovery";
import { useSessionStore } from "@/stores/session-store";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { workspaceRef } from "@/workspace/ref";
const serverId = "pr-demand",
  workspaceId = "workspace",
  workspaceKey = workspaceRef(serverId, workspaceId).key,
  cwd = "/repo";
function Content() {
  const data = useRetainedPullRequestData({ serverId, cwd }, "content");
  return <span data-testid="content">{data.data?.title}</span>;
}
function Rail() {
  const descriptor = usePullRequestPanelDescriptor(
    { kind: "pull_request" },
    { serverId, workspaceId },
  );
  return <span>{descriptor.label}</span>;
}
let latestDiscoveredPullRequest = false;
function Discovery({ active, workspaceActive }: { active: boolean; workspaceActive: boolean }) {
  latestDiscoveredPullRequest = useWorkspacePullRequestDiscovery({
    workspaceKey,
    serverId,
    cwd,
    workspaceActive,
    isGit: true,
    layoutMode: "single-pane",
    explorerOpen: active,
  });
  return null;
}
function createSource() {
  const calls = { status: 0, timeline: 0 };
  const connection = createHostConnection();
  const client = createConnectedHostClient({
    serverId,
    connection,
    answers: {
      async checkoutPrStatus() {
        calls.status++;
        return {
          cwd,
          forge: "github",
          requestId: "status",
          error: null,
          githubFeaturesEnabled: true,
          status: {
            forge: "github",
            number: 42,
            url: "https://github.com/acme/repo/pull/42",
            title: "Retained PR",
            state: "open",
            baseRefName: "main",
            headRefName: "feature",
            isMerged: false,
            isDraft: false,
            mergeable: "UNKNOWN",
            checks: [],
            reviewDecision: null,
            repoOwner: "acme",
            repoName: "repo",
          },
        };
      },
      async pullRequestTimeline() {
        calls.timeline++;
        return {
          cwd,
          requestId: "timeline",
          prNumber: 42,
          items: [],
          truncated: false,
          error: null,
          githubFeaturesEnabled: true,
        };
      },
    },
  });
  return { client, connection, calls };
}
beforeEach(async () => {
  useSessionStore.getState().initializeSession(serverId, null);
  useSessionStore.getState().setWorkspaces(
    serverId,
    new Map([
      [
        workspaceId,
        {
          id: workspaceId,
          projectId: "project",
          projectDisplayName: "Project",
          projectCustomName: null,
          projectRootPath: cwd,
          workspaceDirectory: cwd,
          projectKind: "git",
          workspaceKind: "local_checkout",
          name: "main",
          status: "done",
          createdAt: null,
          lastUserMessageAt: null,
          statusEnteredAt: null,
          archivingAt: null,
          diffStat: null,
          scripts: [],
        },
      ],
    ]),
  );
  await useWorkspaceLayoutStore.persist.rehydrate();
  useWorkspaceLayoutStore.setState({
    layoutMode: "single-pane",
    layoutByWorkspace: {},
    explorerSidebarPaneIdByWorkspace: {},
  });
});
afterEach(() => {
  cleanup();
  useSessionStore.getState().clearSession(serverId);
  onlineManager.setOnline(true);
});
it("runs real PR descriptor/content/discovery hooks through hidden invalidation, reconnect and close opt-out", async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const source = createSource();
  const store: HostRuntimeStore = await connectHostRuntime({ serverId, client: source.client });
  useSessionStore.getState().setWorkspaces(
    serverId,
    new Map([
      [
        workspaceId,
        {
          id: workspaceId,
          projectId: "project",
          projectDisplayName: "Project",
          projectCustomName: null,
          projectRootPath: cwd,
          workspaceDirectory: cwd,
          projectKind: "git",
          workspaceKind: "local_checkout",
          name: "main",
          status: "done",
          createdAt: null,
          lastUserMessageAt: null,
          statusEnteredAt: null,
          archivingAt: null,
          diffStat: null,
          scripts: [],
        },
      ],
    ]),
  );
  useWorkspaceLayoutStore
    .getState()
    .openTab({ workspaceKey, target: { kind: "files" }, intent: "reveal" });
  function Tree({
    surface,
    content,
    otherRail = false,
    workspaceActive = true,
  }: {
    surface: boolean;
    content: boolean;
    otherRail?: boolean;
    workspaceActive?: boolean;
  }) {
    return (
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider store={store}>
          <ToastApiProvider api={toastApi}>
            <Discovery active={surface} workspaceActive={workspaceActive} />
          </ToastApiProvider>
          <RetainedPanelActivity active={surface && workspaceActive}>
            <Rail />
            <RetainedPanelActivity active={content}>
              <Content />
            </RetainedPanelActivity>
          </RetainedPanelActivity>
          {otherRail ? <Rail /> : null}
        </HostRuntimeStoreProvider>
      </QueryClientProvider>
    );
  }
  const tabs = () =>
    collectAllTabs(useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].root);
  const view = render(<Tree surface={false} content={false} />);
  expect(source.calls).toEqual({ status: 0, timeline: 0 });
  view.rerender(<Tree surface={true} content={false} />);
  await waitFor(() => expect(source.calls).toEqual({ status: 1, timeline: 0 }));
  await waitFor(() => expect(tabs().some((tab) => tab.target.kind === "pull_request")).toBe(true));
  expect(useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey].focusedPaneId).toBe(
    "main",
  );
  view.rerender(<Tree surface={true} content={true} />);
  await waitFor(() => expect(source.calls).toEqual({ status: 1, timeline: 1 }));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await waitFor(() =>
    expect(document.querySelector('[data-testid="content"]')?.textContent).toBe("Retained PR"),
  );
  const cached = queryClient
    .getQueryCache()
    .getAll()
    .map((query) => query.state.data);
  expect(latestDiscoveredPullRequest).toBe(true);
  view.rerender(<Tree surface={false} content={false} />);
  // Closing Explorer keeps reporting the known cached PR (e.g. for the New Tab menu) without refetching.
  expect(latestDiscoveredPullRequest).toBe(true);
  await act(async () => {
    source.connection.disconnect();
    onlineManager.setOnline(false);
    await queryClient.invalidateQueries();
    onlineManager.setOnline(true);
    source.connection.reconnect();
  });
  view.rerender(<Tree surface={false} content={false} />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  expect(source.calls).toEqual({ status: 1, timeline: 1 });
  expect(
    queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.state.data),
  ).toEqual(cached);
  view.rerender(<Tree surface={false} content={false} otherRail />);
  await waitFor(() => expect(source.calls).toEqual({ status: 2, timeline: 1 }));
  view.rerender(<Tree surface={true} content={true} />);
  await waitFor(() => expect(source.calls).toEqual({ status: 2, timeline: 2 }));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const prTab = tabs().find((tab) => tab.target.kind === "pull_request")!;
  act(() => useWorkspaceLayoutStore.getState().closeTab(workspaceKey, prTab.tabId));
  view.rerender(<Tree surface={false} content={false} />);
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  view.rerender(<Tree surface={true} content={false} />);
  await waitFor(() => expect(source.calls).toEqual({ status: 3, timeline: 2 }));
  expect(tabs().some((tab) => tab.target.kind === "pull_request")).toBe(false);
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  view.rerender(<Tree surface content workspaceActive={false} />);
  await act(async () => {
    await queryClient.invalidateQueries();
  });
  expect(source.calls).toEqual({ status: 3, timeline: 2 });
  view.rerender(<Tree surface content />);
  await waitFor(() => expect(source.calls).toEqual({ status: 4, timeline: 3 }));
  expect(tabs().some((tab) => tab.target.kind === "pull_request")).toBe(false);
  view.unmount();
  store.dispose();
  queryClient.clear();
});

it("avoids creating PR query cache entries while compact Explorer is closed across workspace switches", async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const source = createSource();
  const store: HostRuntimeStore = await connectHostRuntime({ serverId, client: source.client });

  function CompactDiscovery({
    currentWorkspaceKey,
    currentCwd,
  }: {
    currentWorkspaceKey: string;
    currentCwd: string;
  }) {
    useWorkspacePullRequestDiscovery({
      workspaceKey: currentWorkspaceKey,
      serverId,
      cwd: currentCwd,
      workspaceActive: true,
      isGit: true,
      layoutMode: "compact",
      explorerOpen: false,
    });
    return null;
  }

  const renderFor = (currentWorkspaceKey: string, currentCwd: string) => (
    <QueryClientProvider client={queryClient}>
      <HostRuntimeStoreProvider store={store}>
        <CompactDiscovery currentWorkspaceKey={currentWorkspaceKey} currentCwd={currentCwd} />
      </HostRuntimeStoreProvider>
    </QueryClientProvider>
  );

  const view = render(renderFor(workspaceKey, "/repo-one"));
  view.rerender(renderFor(workspaceRef(serverId, "workspace-2").key, "/repo-two"));

  expect(source.calls).toEqual({ status: 0, timeline: 0 });
  expect(queryClient.getQueryCache().getAll()).toHaveLength(0);

  view.unmount();
  store.dispose();
  queryClient.clear();
});

it("updates discovered PR status when an in-flight read finishes after Explorer closes", async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let releaseStatus: (() => void) | null = null;
  const connection = createHostConnection();
  const client = createConnectedHostClient({
    serverId,
    connection,
    answers: {
      async checkoutPrStatus() {
        await new Promise<void>((resolve) => {
          releaseStatus = resolve;
        });
        return {
          cwd,
          forge: "github",
          requestId: "status",
          error: null,
          githubFeaturesEnabled: true,
          status: {
            forge: "github",
            number: 99,
            url: "https://github.com/acme/repo/pull/99",
            title: "Late PR",
            state: "open",
            baseRefName: "main",
            headRefName: "feature",
            isMerged: false,
            isDraft: false,
            mergeable: "UNKNOWN",
            checks: [],
            reviewDecision: null,
            repoOwner: "acme",
            repoName: "repo",
          },
        };
      },
    },
  });
  const store: HostRuntimeStore = await connectHostRuntime({ serverId, client });

  latestDiscoveredPullRequest = false;
  const renderDiscovery = (active: boolean) => (
    <QueryClientProvider client={queryClient}>
      <HostRuntimeStoreProvider store={store}>
        <Discovery active={active} workspaceActive />
      </HostRuntimeStoreProvider>
    </QueryClientProvider>
  );

  const view = render(renderDiscovery(true));
  await waitFor(() => expect(releaseStatus).toBeTypeOf("function"));

  // Close Explorer while the initial status read is still in flight.
  view.rerender(renderDiscovery(false));
  expect(latestDiscoveredPullRequest).toBe(false);

  // When the in-flight read resolves, useHasPullRequest must observe the cache write.
  await act(async () => {
    releaseStatus?.();
  });

  await waitFor(() => expect(latestDiscoveredPullRequest).toBe(true));

  view.unmount();
  store.dispose();
  queryClient.clear();
});
