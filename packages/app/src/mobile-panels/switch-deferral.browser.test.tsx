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
import { AfterWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import { Composer } from "@/composer";
import type { ComposerTextSource } from "@/composer/text-source";
import { KeyboardShiftProvider } from "@/keyboard/shift";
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
  return { asked };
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
      agentVisibility={state.agentVisibility}
      agentsHydrated={false}
      branchName={null}
      markdownPathOpener={PATH_OPENER}
    />
  );
}

function Workspace() {
  const model = useMemo(() => createTestWorkspaceScreenModel(WORKSPACE), []);
  return (
    <ToastProvider>
      <WorkspaceProvider workspace={WORKSPACE}>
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

const EMPTY_TEXT_SOURCE: ComposerTextSource = {
  subscribe: () => () => {},
  getSnapshot: () => "",
};
const EMPTY_ATTACHMENTS: [] = [];
const EMPTY_TEXT_REPLACEMENT = {
  kind: "initial" as const,
  documentKey: "doc-1",
  key: "doc-1:0",
  text: "",
};
const NOOP = () => {};
const DICTATION_TARGET = { key: "agent-1", draftKey: "agent-1", open: null };
const ZERO_REVISION = () => 0;

describe("composer deferral during a workspace switch", () => {
  it("defers ComposerForgeBinding checkout query on empty drafts during a switch until reveal", async () => {
    const host = await connectRecordingHost();
    const view = await mount();
    await view.startSwitch();
    await view.render(
      <ToastProvider>
        <CoreRegistriesProvider registries={createCoreRegistries()}>
          <CommandCenterProvider>
            <KeyboardShiftProvider>
              <Composer
                serverId={SERVER_ID}
                agentId="agent-1"
                dictationTarget={DICTATION_TARGET}
                workspaceId={WORKSPACE.workspaceId}
                isPaneFocused
                textSource={EMPTY_TEXT_SOURCE}
                onChangeText={NOOP}
                textReplacement={EMPTY_TEXT_REPLACEMENT}
                attachments={EMPTY_ATTACHMENTS}
                onChangeAttachments={NOOP}
                cwd={DIRECTORY}
                getDraftRevision={ZERO_REVISION}
                clearDraft={NOOP}
                isCompactLayout
              />
            </KeyboardShiftProvider>
          </CommandCenterProvider>
        </CoreRegistriesProvider>
      </ToastProvider>,
    );

    expect(host.asked).not.toContain("checkout");

    await view.reveal();
    await vi.waitFor(() => expect(host.asked).toContain("checkout"));
  });
});
