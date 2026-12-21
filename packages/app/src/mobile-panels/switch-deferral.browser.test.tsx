import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import {
  AfterWorkspaceSwitch,
  useWorkspaceSwitchControllerForTest,
  WorkspaceSwitchProvider,
} from "@/mobile-panels/switch-cover";
import type { WorkspaceSwitchController } from "@/mobile-panels/workspace-switch";
import { useWorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import { useWaitBeforeChatReads } from "@/screens/workspace/use-wait-before-chat-reads";
import { useWorkspaceCheckoutStatus } from "@/screens/workspace/use-workspace-checkout-status";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { useSessionStore } from "@/stores/session-store";
import { useSubagentsForParent } from "@/subagents/select";

const SERVER_ID = "srv-deferral";
const WORKSPACE_ID = "ws-1";
const DIRECTORY = "/repo";
const NO_SCRIPTS: never[] = [];
const NO_PENDING = new Set<string>();

function pane(kind: "agent" | "terminal"): WorkspacePaneState {
  return { activeTab: { descriptor: { target: { kind } } } } as unknown as WorkspacePaneState;
}

/** A host that only records what it was asked. */
function createRecordingHost() {
  const asked: string[] = [];
  const client = {
    async listTerminals() {
      asked.push("terminals");
      return { terminals: [] };
    },
    async getCheckoutStatus(cwd: string) {
      asked.push("checkout");
      return { cwd, isGit: false, error: null };
    },
    async listProviderSubagents() {
      asked.push("subagents");
      return { subagents: [] };
    },
  } as unknown as DaemonClient;
  return { client, asked };
}

function HostReads({ client, tab }: { client: DaemonClient; tab: "agent" | "terminal" }) {
  const waitBeforeChatReads = useWaitBeforeChatReads(pane(tab));
  useWorkspaceTerminals({
    client,
    isConnected: true,
    isRouteFocused: true,
    normalizedServerId: SERVER_ID,
    normalizedWorkspaceId: WORKSPACE_ID,
    workspaceDirectory: DIRECTORY,
    workspaceScripts: NO_SCRIPTS,
    pendingScriptTerminalIds: NO_PENDING,
    beforeRead: waitBeforeChatReads,
  });
  useWorkspaceCheckoutStatus({
    client,
    isConnected: true,
    isRouteFocused: true,
    normalizedServerId: SERVER_ID,
    normalizedWorkspaceId: WORKSPACE_ID,
    workspaceDirectory: DIRECTORY,
    beforeRefresh: waitBeforeChatReads,
  });
  return null;
}

function Subagents() {
  useSubagentsForParent({ serverId: SERVER_ID, parentAgentId: "parent" });
  return null;
}

const noop = () => {};
const SWITCH_OVERRIDES = { prepare: () => noop, navigate: noop };
let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  useSessionStore.getState().clearSession(SERVER_ID);
});

function mount(queryClient = new QueryClient()) {
  let controller: WorkspaceSwitchController | null = null;
  function Probe() {
    controller = useWorkspaceSwitchControllerForTest();
    return null;
  }
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (children: ReactNode) =>
    act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <WorkspaceSwitchProvider overrides={SWITCH_OVERRIDES} bindNavigation={false}>
              <Probe />
              {children}
            </WorkspaceSwitchProvider>
          </I18nextProvider>
        </QueryClientProvider>,
      );
    });
  const destination = () => {
    const opening = controller?.getOpeningDestination(SERVER_ID, WORKSPACE_ID);
    if (!opening) throw new Error("no switch is in flight");
    return opening;
  };
  return {
    render,
    async startSwitch() {
      if (!controller) await render(null);
      act(() => {
        controller?.begin({ serverId: SERVER_ID, workspaceId: WORKSPACE_ID }, noop);
      });
    },
    reveal: () =>
      act(async () => {
        const opening = destination();
        opening.laidOut();
        opening.present({ kind: "fallthrough", view: "chat" });
      }),
    cancelSwitch: () => act(async () => controller?.cancel()),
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
    const view = mount();
    await view.render(offscreen());

    expect(isMounted("offscreen")).toBe(true);
  });

  it("mounts when the switch it mounted into ends, and stays through the next one", async () => {
    const view = mount();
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
    const view = mount();
    await view.startSwitch();
    await view.render(offscreen(true));

    expect(isMounted("offscreen")).toBe(true);
  });
});

describe("host reads during a switch", () => {
  it("holds a chat's terminal list until the reveal", async () => {
    const host = createRecordingHost();
    const view = mount();
    await view.startSwitch();
    await view.render(<HostReads client={host.client} tab="agent" />);

    // The header's title waits on the first checkout status, so it is not held.
    expect(host.asked).toEqual(["checkout"]);

    await view.reveal();
    await vi.waitFor(() => expect(host.asked).toEqual(["checkout", "terminals"]));
  });

  it("holds the refresh of a checkout status the app already has", async () => {
    const queryClient = new QueryClient();
    const host = createRecordingHost();
    const view = mount(queryClient);
    await view.render(<HostReads client={host.client} tab="agent" />);
    await vi.waitFor(() => expect(host.asked.sort()).toEqual(["checkout", "terminals"]));
    await view.render(null);
    host.asked.length = 0;

    await view.startSwitch();
    await view.render(<HostReads client={host.client} tab="agent" />);
    expect(host.asked).toEqual([]);

    await view.cancelSwitch();
    await vi.waitFor(() => expect(host.asked).toEqual(["checkout"]));
  });

  it("reads at once for a tab that draws from the answer", async () => {
    const host = createRecordingHost();
    const view = mount();
    await view.startSwitch();
    await view.render(<HostReads client={host.client} tab="terminal" />);

    expect(host.asked.sort()).toEqual(["checkout", "terminals"]);
  });

  it("holds the subagent list until the reveal", async () => {
    const host = createRecordingHost();
    useSessionStore.getState().initializeSession(SERVER_ID, host.client);
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: null,
      version: null,
      features: { providerSubagents: true },
    });
    const view = mount();
    await view.startSwitch();
    await view.render(<Subagents />);
    expect(host.asked).toEqual([]);

    await view.reveal();
    await vi.waitFor(() => expect(host.asked).toEqual(["subagents"]));
  });
});
