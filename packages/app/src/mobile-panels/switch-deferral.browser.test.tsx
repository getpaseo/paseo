import { useDictation } from "@/hooks/use-dictation";
import { mountServerDataPushRouter } from "@/data/push-router";
import { CommandCenterProvider, useCommandCenterContributions } from "@/command-center/provider";
import { CommandCenterWorkspaceActions } from "@/command-center/workspace-registration";
import { createCoreRegistries } from "@/core-actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { createMemoryRouteLocationStore, RouteLocationProvider } from "@/navigation/route-location";
import { useSidebarSelectedWorkspace } from "@/components/sidebar/sidebar-selected-workspace";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClientProvider } from "@tanstack/react-query";
import React, { act, useMemo, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { AfterWorkspaceSwitch, useWorkspaceSwitchSubscription } from "@/mobile-panels/switch-cover";
import { ToastProvider } from "@/contexts/toast-context";
import { queryClient } from "@/data/query-client";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { WorkspaceSync } from "@/screens/workspace/sync";
import { useWorkspaceScreenState } from "@/screens/workspace/use-workspace-screen-state";
import { useSessionStore } from "@/stores/session-store";
import { FOCUSED_PANE_PLACEMENT, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { useSubagentsForParent } from "@/subagents/select";
import { createConnectedHostClient } from "@/test/connected-host";
import {
  seedRuntimeWorkspaces,
  seedSessionHostClient,
  seedSessionHosts,
} from "@/test/seed-session";
import { createSwitchDriver } from "@/test/workspace-switch";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

const SERVER_ID = "srv-deferral";
const WORKSPACE = workspaceRef(SERVER_ID, "ws-1");
const DIRECTORY = "/repo";
const NONE: string[] = [];
const PATH_OPENER = { cancel: () => {} };

type HostReads = Pick<
  DaemonClient,
  "getCheckoutStatus" | "listTerminals" | "getProvidersSnapshot" | "listProviderSubagents"
>;

/** A connected host that records which of the reads under test it was asked. */
async function connectRecordingHost() {
  const asked: string[] = [];
  const reads: HostReads = {
    async getCheckoutStatus(cwd) {
      asked.push("checkout");
      return {
        cwd,
        isGit: false,
        isPaseoOwnedWorktree: false,
        repoRoot: null,
        currentBranch: null,
        isDirty: null,
        baseRef: null,
        aheadBehind: null,
        aheadOfOrigin: null,
        behindOfOrigin: null,
        hasRemote: false,
        remoteUrl: null,
        error: null,
        requestId: "checkout",
      };
    },
    async listTerminals() {
      asked.push("terminals");
      return { terminals: [], requestId: "terminals" };
    },
    async getProvidersSnapshot() {
      asked.push("providers");
      return { entries: [], generatedAt: "2026-12-21T00:00:00.000Z", requestId: "providers" };
    },
    async listProviderSubagents(parentAgentId) {
      asked.push("subagents");
      return { parentAgentId, subagents: [], error: null, requestId: "subagents" };
    },
  };
  const features = { providersSnapshot: true, providerSubagents: true };
  const client = createConnectedHostClient({ serverId: SERVER_ID, features, answers: reads });
  await seedSessionHostClient(SERVER_ID, client);
  const session = useSessionStore.getState();
  session.initializeSession(SERVER_ID, client);
  session.updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: null,
    version: null,
    features,
  });
  seedRuntimeWorkspaces(
    SERVER_ID,
    new Map([
      [
        WORKSPACE.workspaceId,
        {
          id: WORKSPACE.workspaceId,
          name: "Workspace",
          projectId: "project",
          projectDisplayName: "repo",
          projectRootPath: DIRECTORY,
          workspaceDirectory: DIRECTORY,
          projectKind: "git",
          workspaceKind: "local_checkout",
          status: "done",
          statusEnteredAt: null,
          createdAt: null,
          lastUserMessageAt: null,
          archivingAt: null,
          diffStat: null,
          scripts: [],
        },
      ],
    ]),
  );
  return { asked, client };
}

function openTab(kind: "agent" | "terminal") {
  useWorkspaceLayoutStore.getState().openTab({
    workspaceKey: WORKSPACE.key,
    target: kind === "agent" ? { kind, agentId: "agent-1" } : { kind, terminalId: "terminal-1" },
    intent: "new",
    placement: FOCUSED_PANE_PLACEMENT,
  });
}

/** The workspace screen's own state and sync, which decide what a switch holds. */
function Screen() {
  const state = useWorkspaceScreenState(true);
  return (
    <WorkspaceSync
      isFocused
      isPaneFocused
      isContentMounted={false}
      visibleAgentIds={NONE}
      layoutTabs={state.layoutTabs}
      focusedPane={state.focusedPane}
      terminals={state.terminals}
      isTerminalCreateActive={false}
      agentVisibility={state.agentVisibility}
      agentsHydrated={false}
      branchName={null}
      markdownPathOpener={PATH_OPENER}
    />
  );
}

function Workspace({ workspace = WORKSPACE }) {
  const model = useMemo(() => createTestWorkspaceScreenModel(workspace), [workspace]);
  return (
    <ToastProvider>
      <WorkspaceProvider workspace={workspace}>
        <WorkspaceScreenModelProvider model={model}>
          <Screen />
        </WorkspaceScreenModelProvider>
      </WorkspaceProvider>
    </ToastProvider>
  );
}

function Subagents() {
  useSubagentsForParent({ serverId: SERVER_ID, parentAgentId: "parent" });
  return null;
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  ensurePanelsRegistered();
  useWorkspaceLayoutStore.setState({ layoutByWorkspace: {} });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => seedSessionHosts([]));
  useSessionStore.getState().clearSession(SERVER_ID);
  queryClient.clear();
});

async function mount() {
  const driver = createSwitchDriver(WORKSPACE);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (children: ReactNode) =>
    act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <driver.Provider>{children}</driver.Provider>
          </I18nextProvider>
        </QueryClientProvider>,
      );
    });
  // The provider has to be up before a switch can begin.
  await render(null);
  return {
    render,
    startSwitch: driver.begin,
    reveal: driver.reveal,
    cancelSwitch: driver.cancel,
  };
}

function isMounted(testId: string): boolean {
  return document.querySelector(`[data-testid="${testId}"]`) !== null;
}

describe("AfterWorkspaceSwitch", () => {
  const offscreen = (needed = false) => (
    <AfterWorkspaceSwitch needed={needed}>
      <div data-testid="offscreen" />
    </AfterWorkspaceSwitch>
  );

  it("mounts at once outside a switch", async () => {
    const view = await mount();
    await view.render(offscreen());

    expect(isMounted("offscreen")).toBe(true);
  });

  it("mounts when the switch it mounted into ends, and stays through the next one", async () => {
    const view = await mount();
    await view.startSwitch();
    await view.render(offscreen());
    expect(isMounted("offscreen")).toBe(false);

    await view.reveal();
    expect(isMounted("offscreen")).toBe(true);

    await view.startSwitch();
    await view.render(offscreen());
    expect(isMounted("offscreen")).toBe(true);
  });

  it("mounts during a switch when something needs it", async () => {
    const view = await mount();
    await view.startSwitch();
    await view.render(offscreen(true));

    expect(isMounted("offscreen")).toBe(true);
  });
});

describe("host reads during a switch", () => {
  const all = ["checkout", "providers", "terminals"];

  it("opens terminal updates only after chat reveal and releases them on exit", async () => {
    const { client } = await connectRecordingHost();
    const events: string[] = [];
    const stop = mountServerDataPushRouter({
      serverId: SERVER_ID,
      queryClient,
      client: {
        observeEvents: client.observeEvents,
        observeDiff: client.observeDiff,
        getProvidersSnapshot: client.getProvidersSnapshot,
        observeTerminals({ workspaceId }) {
          events.push("open " + workspaceId);
          return {
            subscriptionId: "terminals",
            ready: new Promise(() => {}),
            subscribe: () => () => {},
            release: async () => {
              events.push("close");
            },
          };
        },
      },
    });
    try {
      openTab("agent");
      const view = await mount();
      await view.render(<Workspace workspace={workspaceRef(SERVER_ID, "previous")} />);
      await view.startSwitch();
      await view.render(<Workspace />);
      expect(events).toEqual([]);
      await view.reveal();
      expect(events).toEqual(["open ws-1"]);
      await view.render(null);
      expect(events).toEqual(["open ws-1", "close"]);
      // On a first visit the screen can mount before it knows which tab to show.
      events.length = 0;
      useWorkspaceLayoutStore.setState({ layoutByWorkspace: {} });
      await view.startSwitch();
      await view.render(<Workspace />);
      act(() => openTab("agent"));
      await view.reveal();
      expect(events).toEqual(["open ws-1"]);
    } finally {
      stop();
    }
  });

  it("holds a chat's terminal and provider reads until the reveal", async () => {
    const host = await connectRecordingHost();
    openTab("agent");
    const view = await mount();
    await view.startSwitch();
    await view.render(<Workspace />);

    // The header's title waits on the first checkout status, so it is not held.
    expect(host.asked).toEqual(["checkout"]);

    await view.reveal();
    await vi.waitFor(() => expect(host.asked.sort()).toEqual(all));
  });

  it("holds the refresh of a checkout status the app already has", async () => {
    const host = await connectRecordingHost();
    openTab("agent");
    const view = await mount();
    await view.render(<Workspace />);
    await vi.waitFor(() => expect(host.asked.sort()).toEqual(all));
    await view.render(null);
    host.asked.length = 0;

    await view.startSwitch();
    await view.render(<Workspace />);
    expect(host.asked).toEqual([]);

    await view.cancelSwitch();
    await vi.waitFor(() => expect(host.asked).toEqual(["checkout"]));
  });

  it("reads at once for a tab that draws from the answer", async () => {
    const host = await connectRecordingHost();
    openTab("terminal");
    const view = await mount();
    await view.startSwitch();
    await view.render(<Workspace />);

    await vi.waitFor(() => expect(host.asked.sort()).toEqual(all));
  });

  it("holds the subagent list until the reveal", async () => {
    const host = await connectRecordingHost();
    const view = await mount();
    await view.startSwitch();
    await view.render(<Subagents />);
    expect(host.asked).toEqual([]);

    await view.reveal();
    await vi.waitFor(() => expect(host.asked).toEqual(["subagents"]));
  });
});

it("holds the sidebar selection until reveal", async () => {
  const view = await mount();
  const routes = createMemoryRouteLocationStore("/h/srv-deferral/workspace/old");
  function Selection() {
    return <span>{useSidebarSelectedWorkspace()?.workspaceId}</span>;
  }
  await view.render(
    <RouteLocationProvider store={routes}>
      <Selection />
    </RouteLocationProvider>,
  );
  expect(container?.textContent).toBe("old");
  await view.startSwitch();
  act(() => {
    routes.setPathname("/h/srv-deferral/workspace/ws-1");
  });
  expect(container?.textContent).toBe("old");
  await view.reveal();
  expect(container?.textContent).toBe("ws-1");
});

it("publishes the destination's file search action after reveal", async () => {
  const view = await mount();
  const routes = createMemoryRouteLocationStore("/");
  function Commands() {
    const { contributions } = useCommandCenterContributions();
    return (
      <span>
        {contributions.some((action) => action.id.startsWith("workspace-files:"))
          ? "files"
          : "none"}
      </span>
    );
  }
  await view.render(
    <RouteLocationProvider store={routes}>
      <ToastProvider>
        <CoreRegistriesProvider registries={createCoreRegistries()}>
          <CommandCenterProvider>
            <CommandCenterWorkspaceActions />
            <Commands />
          </CommandCenterProvider>
        </CoreRegistriesProvider>
      </ToastProvider>
    </RouteLocationProvider>,
  );
  await view.startSwitch();
  act(() => routes.setPathname("/h/srv-deferral/workspace/ws-1"));
  expect(container?.textContent).toBe("none");
  await view.reveal();
  expect(container?.textContent).toBe("files");
});

it("switches the idle dictation target in one commit", async () => {
  const view = await mount();
  const commits: string[] = [];
  function Editor({ targetKey }: { targetKey: string }) {
    const { status } = useDictation({ targetKey, client: null, onTranscript: () => {} });
    return <span>{status.kind}</span>;
  }
  const recordCommit = recordPhases(commits);
  const editor = (target: string) => (
    <React.Profiler id="editor" onRender={recordCommit}>
      <Editor targetKey={target} />
    </React.Profiler>
  );
  await view.render(editor("first"));
  commits.length = 0;
  await view.render(editor("second"));
  expect(container?.textContent).toBe("idle");
  expect(commits).toEqual(["update"]);
});

function recordPhases(commits: string[]): React.ProfilerOnRenderCallback {
  return (_, phase) => commits.push(phase);
}

it("hands live updates to the final destination and skips abandoned subscriptions", async () => {
  const events: string[] = [];
  function source(id: string) {
    let value = "empty";
    const listeners = new Set<() => void>();
    return {
      read: () => value,
      publish(next: string) {
        value = next;
        for (const listener of listeners) listener();
      },
      subscribe(notify: () => void) {
        events.push("open " + id);
        listeners.add(notify);
        return () => {
          events.push("close " + id);
          listeners.delete(notify);
        };
      },
    };
  }
  function Track({ store }: { store: ReturnType<typeof source> }) {
    const subscribe = useWorkspaceSwitchSubscription(store.subscribe);
    return <span>{React.useSyncExternalStore(subscribe, store.read)}</span>;
  }
  const view = await mount();
  const first = source("first");
  const last = source("last");
  await view.render(<Track store={first} />);
  await view.startSwitch();
  await view.render(<Track store={source("skipped")} />);
  await view.render(<Track store={last} />);
  first.publish("old");
  last.publish("ready");
  expect(events).toEqual(["open first"]);
  await view.reveal();
  expect(events).toEqual(["open first", "close first", "open last"]);
  expect(container?.textContent).toBe("ready");
  act(() => last.publish("updated"));
  expect(container?.textContent).toBe("updated");
  await view.render(null);
  expect(events.at(-1)).toBe("close last");
});
