import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CommandCenterProvider } from "@/command-center/provider";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import {
  SWITCH_SPINNER_DELAY_MS,
  SwitchDestinationProvider,
  useWorkspaceSwitchControllerForTest,
  useWorkspaceSwitchDestination,
  WorkspaceSwitchProvider,
} from "@/mobile-panels/switch-cover";
import { AgentPanelContent, type ConversationSurface } from "@/panels/agent-panel";
import { PaneFocusProvider, PaneProvider } from "@/panels/pane-context";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { SheetPaneHostProvider } from "@/screens/workspace/sheet-pane/host";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore } from "@/stores/session-store";
import { createTestIdleAgent } from "@/test/agent";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { testPane } from "@/test/pane";
import { PENDING_VIEWED_TIMELINE } from "@/test/viewed-timeline";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import type { StreamItem } from "@/types/stream";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "srv-overlay-scope";
const AGENT_ID = "agent-overlay-scope";
const WORKSPACE = workspaceRef(SERVER_ID, "ws-overlay-scope");
const NOOP = () => {};
const SHEET_PANE_HOST = { isWorkspaceFocused: true };
const AGENT_TARGET = { kind: "agent" as const, agentId: AGENT_ID };
const SURFACE: ConversationSurface = {
  kind: "pane",
  id: "tab-agent-1",
  host: "main",
};
const PANE_FOCUS_VALUE = {
  isWorkspaceFocused: true,
  isPaneFocused: true,
  isInteractive: true,
  focusPane: NOOP,
};

function makeAgent() {
  return createTestIdleAgent({
    serverId: SERVER_ID,
    id: AGENT_ID,
    workspaceId: WORKSPACE.workspaceId,
    title: "Cold History Agent",
    model: "claude-opus-4-6",
    runtimeInfo: {
      provider: "claude",
      sessionId: null,
      model: "claude-opus-4-6",
    },
  });
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let runtimeStore: HostRuntimeStore | null = null;
let hostConnection = createHostConnection();
let workspaceModel: ReturnType<typeof createTestWorkspaceScreenModel> | null = null;

beforeEach(async () => {
  await page.viewport(1280, 800);
  hostConnection = createHostConnection();
  const client = createConnectedHostClient({
    serverId: SERVER_ID,
    features: { providersSnapshot: true },
    connection: hostConnection,
    answers: {
      getProvidersSnapshot: () => new Promise(() => {}),
    },
  });
  runtimeStore = await connectHostRuntime({ serverId: SERVER_ID, client });
  workspaceModel = createTestWorkspaceScreenModel(WORKSPACE);

  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, client, 1);
  const agent = makeAgent();
  store.setAgents(SERVER_ID, new Map([[agent.id, agent]]));
  store.updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: "devbox",
    version: "0.22.3",
    features: { providersSnapshot: true },
  });
  store.setViewedTimelineSync(SERVER_ID, PENDING_VIEWED_TIMELINE);

  container = document.createElement("div");
  container.style.width = "800px";
  container.style.height = "600px";
  container.style.display = "flex";
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  vi.useRealTimers();
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  workspaceModel?.dispose();
  workspaceModel = null;
  container?.remove();
  root = null;
  container = null;
  runtimeStore?.syncHosts([]);
  runtimeStore = null;
  useSessionStore.getState().clearSession(SERVER_ID);
});

function AppTestProviders({
  queryClient,
  hostRuntime,
  children,
}: {
  queryClient: QueryClient;
  hostRuntime: HostRuntimeStore;
  children: React.ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <HostRuntimeStoreProvider store={hostRuntime}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <ToastProvider>
              <PortalProvider>{children}</PortalProvider>
            </ToastProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </HostRuntimeStoreProvider>
    </QueryClientProvider>
  );
}

function WorkspacePaneTestProviders({
  model,
  children,
}: {
  model: ReturnType<typeof createTestWorkspaceScreenModel>;
  children: React.ReactNode;
}) {
  return (
    <KeyboardShiftProvider>
      <ViewportProvider>
        <CommandCenterProvider>
          <WorkspaceProvider workspace={WORKSPACE}>
            <WorkspaceScreenModelProvider model={model}>
              <SheetPaneHostProvider value={SHEET_PANE_HOST}>{children}</SheetPaneHostProvider>
            </WorkspaceScreenModelProvider>
          </WorkspaceProvider>
        </CommandCenterProvider>
      </ViewportProvider>
    </KeyboardShiftProvider>
  );
}

function AgentPanelUnderTest() {
  return (
    <PaneFocusProvider value={PANE_FOCUS_VALUE}>
      <PaneProvider
        {...testPane({
          workspace: WORKSPACE,
          tabId: "tab-agent-1",
          target: AGENT_TARGET,
        })}
      >
        <AgentPanelContent
          serverId={SERVER_ID}
          workspace={WORKSPACE}
          target={AGENT_TARGET}
          surface={SURFACE}
          isPaneFocused
        />
      </PaneProvider>
    </PaneFocusProvider>
  );
}

async function renderInWorkspace(children: React.ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  await act(async () => {
    root?.render(
      <AppTestProviders queryClient={queryClient} hostRuntime={runtimeStore!}>
        <WorkspacePaneTestProviders model={workspaceModel!}>{children}</WorkspacePaneTestProviders>
      </AppTestProviders>,
    );
  });
}

function renderAgentPanel() {
  return renderInWorkspace(<AgentPanelUnderTest />);
}

function element(testId: string): HTMLElement | null {
  return container!.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

/** How opaque `target` is on screen, through every ancestor. */
function seenOpacity(target: HTMLElement): number {
  let opacity = 1;
  for (let node: HTMLElement | null = target; node; node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity);
  }
  return opacity;
}

/** Whether a tap at the middle of `target` would reach it. */
function takesTaps(target: HTMLElement): boolean {
  const rect = target.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  return target.contains(hit);
}

function coverOpacity(): string {
  return getComputedStyle(element("workspace-switch-mask")!).opacity;
}

function panelSwitchOverrides(navigate: () => void) {
  return { prepare: () => NOOP, navigate };
}

/** A phone switching to this workspace: the agent panel mounts into the covered switch. */
async function mountAgentPanelSwitch() {
  let show!: () => void;
  let controller!: NonNullable<ReturnType<typeof useWorkspaceSwitchControllerForTest>>;
  const coverAtCommit: string[] = [];
  const overrides = panelSwitchOverrides(() => show());

  function CommitProbe() {
    useLayoutEffect(() => {
      coverAtCommit.push(element("workspace-switch-mask") ? coverOpacity() : "none");
    });
    return null;
  }

  function Destination() {
    const [shown, setShown] = useState(false);
    show = () => setShown(true);
    controller = useWorkspaceSwitchControllerForTest()!;
    const destination = useWorkspaceSwitchDestination(SERVER_ID, WORKSPACE.workspaceId, shown);
    return (
      <SwitchDestinationProvider value={destination}>
        {shown ? (
          <>
            <AgentPanelUnderTest />
            <CommitProbe />
          </>
        ) : null}
      </SwitchDestinationProvider>
    );
  }

  await renderInWorkspace(
    <WorkspaceSwitchProvider bindNavigation={false} overrides={overrides}>
      <Destination />
    </WorkspaceSwitchProvider>,
  );

  return {
    coverAtCommit,
    begin: () =>
      act(async () => {
        controller.begin({ serverId: SERVER_ID, workspaceId: WORKSPACE.workspaceId }, NOOP);
      }),
    laidOut: () =>
      act(async () => {
        controller.getOpeningDestination(SERVER_ID, WORKSPACE.workspaceId)?.laidOut();
      }),
  };
}

function composerTextbox(): HTMLElement {
  return element("message-input-root")!.querySelector<HTMLElement>('[role="textbox"], textarea')!;
}

function deliverHistory(items: StreamItem[]) {
  useSessionStore.getState().applyAgentTimelineResponseState(SERVER_ID, AGENT_ID, {
    items,
    head: [],
    range: null,
    older: "none",
    newer: false,
    synchronized: true,
    acknowledgedClientMessageIds: [],
  });
}

const HISTORY: StreamItem[] = [
  {
    kind: "user_message",
    id: "message-on-device",
    messageId: "message-on-device",
    text: "history from this device",
    timestamp: new Date("2026-12-01T00:00:00.000Z"),
  },
];

async function deliverEmptyHistory() {
  await act(async () => {
    useSessionStore.getState().applyAgentTimelineResponseState(SERVER_ID, AGENT_ID, {
      items: [],
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });
  });
}

function findChatList(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
}

describe("AgentPanel first visit to a chat with no local history", () => {
  // The list places itself at the newest message once, when it mounts. Mounted before its messages,
  // it has nothing to place and is out of position when they arrive.
  it("mounts the chat's list only once its history arrives", async () => {
    await renderAgentPanel();
    await expect.element(page.getByTestId("message-input-root")).toBeVisible();
    await expect.element(page.getByTestId("agent-history-overlay")).toBeVisible();
    expect(findChatList()).toBeNull();

    await deliverEmptyHistory();

    await expect.poll(findChatList).not.toBeNull();
  });
});

describe("AgentPanel ChatHistoryLoadingOverlay scoping", () => {
  it("keeps the composer uncovered, interactive, and showing the known model while history and provider snapshots are pending", async () => {
    await renderAgentPanel();

    const overlay = page.getByTestId("agent-history-overlay");
    const composerRoot = page.getByTestId("message-input-root");
    const modelTrigger = page.getByTestId("combined-model-selector");

    await expect.element(overlay).toBeVisible();
    await expect
      .element(page.getByTestId(`agent-chat-${AGENT_ID}`))
      .toHaveAttribute("aria-busy", "true");
    await expect.element(composerRoot).toBeVisible();
    await expect.element(modelTrigger).toHaveTextContent("claude-opus-4-6");
    expect(modelTrigger.element().textContent).not.toContain("Loading");

    // The overlay must sit strictly above the composer rather than covering it.
    const overlayRect = overlay.element().getBoundingClientRect();
    const composerRect = composerRoot.element().getBoundingClientRect();
    expect(overlayRect.height).toBeGreaterThan(0);
    expect(composerRect.height).toBeGreaterThan(0);
    expect(overlayRect.bottom).toBeLessThanOrEqual(composerRect.top + 1);

    // Clicking and typing into the composer succeeds while the history overlay is still mounted.
    const textbox = composerRoot.getByRole("textbox");
    await userEvent.click(textbox);
    await userEvent.type(textbox, "Follow-up prompt");
    await expect.element(textbox).toHaveTextContent("Follow-up prompt");
    await expect.element(overlay).toBeVisible();
  });

  it("keeps the composer and says it is reconnecting on a first visit with no connection", async () => {
    await act(async () => {
      hostConnection.disconnect();
    });

    await renderAgentPanel();

    const placeholder = page.getByTestId("agent-history-offline");
    await expect.element(placeholder).toHaveTextContent("Reconnecting");
    await expect
      .element(page.getByTestId(`agent-chat-${AGENT_ID}`))
      .toHaveAttribute("aria-busy", "true");
    await expect.element(page.getByTestId("message-input-root")).toBeVisible();
    expect(page.getByTestId("agent-history-overlay").query()).toBeNull();
    expect(page.getByTestId("agent-reconnecting-toast").query()).toBeNull();
    // Nothing has loaded, so there is no list to claim the chat is empty.
    expect(findChatList()).toBeNull();
  });

  it("reports a failed first load over the history with the host's reason and a retry", async () => {
    const retried: string[] = [];
    useSessionStore.getState().setViewedTimelineSync(SERVER_ID, {
      ...PENDING_VIEWED_TIMELINE,
      getAgentTimelineStatus: () => "error",
      getAgentTimelineError: () => "thread already has an active writer",
      retryVisibleAgentTimeline: (agentId) => retried.push(agentId),
    });

    await renderAgentPanel();

    const callout = page.getByTestId("agent-timeline-sync-error");
    await expect.element(callout).toHaveTextContent("thread already has an active writer");
    await expect
      .element(page.getByTestId(`agent-chat-${AGENT_ID}`))
      .toHaveAttribute("aria-busy", "true");
    await expect.element(page.getByTestId("message-input-root")).toBeVisible();
    await userEvent.click(page.getByTestId("agent-timeline-sync-retry"));
    expect(retried).toEqual([AGENT_ID]);
  });
});

describe("AgentPanel during a phone workspace switch", () => {
  beforeEach(async () => {
    await page.viewport(390, 844);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);
    container!.style.width = "390px";
    container!.style.height = "844px";
  });

  it("covers the chat from its first frame and leaves the composer usable until it is laid out", async () => {
    deliverHistory(HISTORY);
    const panel = await mountAgentPanelSwitch();

    await panel.begin();

    expect(panel.coverAtCommit[0]).toBe("1");
    const composer = element("message-input-root")!;
    const cover = element("workspace-switch-mask")!.getBoundingClientRect();
    expect(cover.height).toBeGreaterThan(0);
    expect(cover.bottom).toBeLessThanOrEqual(composer.getBoundingClientRect().top + 1);
    expect(takesTaps(element(`agent-chat-${AGENT_ID}`)!)).toBe(false);
    expect(takesTaps(composerTextbox())).toBe(true);
    const textbox = page.getByTestId("message-input-root").getByRole("textbox");
    await userEvent.type(textbox, "Follow-up prompt");
    await expect.element(textbox).toHaveTextContent("Follow-up prompt");
    expect(coverOpacity()).toBe("1");

    await panel.laidOut();

    await expect.poll(coverOpacity).toBe("0");
    await expect.element(page.getByText("history from this device")).toBeVisible();
  });

  it("hands a chat only the host can fill to the body loader on one spinner clock", async () => {
    // The device has read its own copy, so only the host can fill the chat.
    useSessionStore.getState().markCachedTimelineRestored(SERVER_ID, AGENT_ID);
    const panel = await mountAgentPanelSwitch();
    vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    await panel.begin();
    await advance(SWITCH_SPINNER_DELAY_MS - 80);
    expect(coverOpacity()).toBe("1");

    await panel.laidOut();
    await advance(16);

    expect(coverOpacity()).toBe("0");
    const loader = element("agent-history-overlay")!;
    expect(seenOpacity(loader)).toBe(0);
    expect(takesTaps(composerTextbox())).toBe(true);
    // Past the delay counted from the switch, short of one restarted at the handoff.
    await advance(80 + 2 * 16);
    expect(seenOpacity(loader)).toBe(1);
  });

  it.each([
    {
      state: "reconnecting",
      testId: "agent-history-offline",
      arrange: () => hostConnection.disconnect(),
    },
    {
      state: "failed first load",
      testId: "agent-timeline-sync-error",
      arrange: () =>
        useSessionStore.getState().setViewedTimelineSync(SERVER_ID, {
          ...PENDING_VIEWED_TIMELINE,
          getAgentTimelineStatus: () => "error",
          getAgentTimelineError: () => "thread already has an active writer",
        }),
    },
  ])("lifts onto the chat body's own $state state", async ({ testId, arrange }) => {
    await act(async () => {
      arrange();
    });
    const panel = await mountAgentPanelSwitch();

    await panel.begin();
    await panel.laidOut();

    await expect.poll(coverOpacity).toBe("0");
    expect(takesTaps(element(testId)!)).toBe(true);
  });

  it("keeps an archived chat's callout reachable while its history is covered", async () => {
    useSessionStore
      .getState()
      .setAgents(SERVER_ID, new Map([[AGENT_ID, { ...makeAgent(), archivedAt: new Date() }]]));
    deliverHistory(HISTORY);
    const panel = await mountAgentPanelSwitch();

    await panel.begin();

    expect(coverOpacity()).toBe("1");
    expect(takesTaps(element("agent-archived-callout")!)).toBe(true);

    await panel.laidOut();

    await expect.poll(coverOpacity).toBe("0");
  });
});
