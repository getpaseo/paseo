import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Platform } from "react-native";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CommandCenterProvider } from "@/command-center/provider";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { AgentPanelContent, type ConversationSurface } from "@/panels/agent-panel";
import { PaneFocusProvider, PaneProvider } from "@/panels/pane-context";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { SheetPaneHostProvider } from "@/screens/workspace/sheet-pane/host";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore } from "@/stores/session-store";
import { createTestIdleAgent } from "@/test/agent";
import { connectHostRuntime, createConnectedHostClient } from "@/test/connected-host";
import { testPane } from "@/test/pane";
import { PENDING_VIEWED_TIMELINE } from "@/test/viewed-timeline";
import type { StreamItem } from "@/types/stream";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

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
let disconnectHost = NOOP;
let workspaceModel: ReturnType<typeof createTestWorkspaceScreenModel> | null = null;

beforeEach(async () => {
  await page.viewport(1280, 800);
  const client = createConnectedHostClient({
    serverId: SERVER_ID,
    features: { providersSnapshot: true },
    answers: {
      getProvidersSnapshot: () => new Promise(() => {}),
      subscribeConnectionStatus: (listener) => {
        disconnectHost = () => listener({ status: "disconnected", reason: "offline" });
        listener({ status: "connected" });
        return NOOP;
      },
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
  (Platform as { OS: string }).OS = ORIGINAL_PLATFORM;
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

async function renderAgentPanel() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  await act(async () => {
    root?.render(
      <AppTestProviders queryClient={queryClient} hostRuntime={runtimeStore!}>
        <WorkspacePaneTestProviders model={workspaceModel!}>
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
        </WorkspacePaneTestProviders>
      </AppTestProviders>,
    );
  });
}

const HISTORY_LENGTH = 30;
const EMPTY_CHAT_LINE = i18n.t("agentStream.empty");

function makeHistory(): StreamItem[] {
  return Array.from({ length: HISTORY_LENGTH }, (_, index) => ({
    kind: "user_message" as const,
    id: `msg-${index}`,
    // Heights vary, so where the list ends is only known once its rows are measured.
    text: `Message ${index + 1}\n${"One more line of the prompt.\n".repeat(index % 7)}`,
    timestamp: new Date(Date.UTC(2026, 3, 20, 0, index)),
  }));
}

async function deliverHistory(items: StreamItem[]) {
  await act(async () => {
    useSessionStore.getState().applyAgentTimelineResponseState(SERVER_ID, AGENT_ID, {
      items,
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

function distanceFromNewestMessage(): number {
  const list = findChatList();
  if (!list) return Number.POSITIVE_INFINITY;
  return list.scrollHeight - list.clientHeight - list.scrollTop;
}

const ORIGINAL_PLATFORM = Platform.OS;

/** Draws the chat with that platform's list. The rest of the panel stays the web one. */
function setChatListPlatform(platform: string) {
  (Platform as { OS: string }).OS = platform;
}

/** Resolves once the next frame is on screen, after everything that could still move it. */
async function nextPaintedFrame() {
  await new Promise(requestAnimationFrame);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A list still placing itself stays transparent, so the reader sees no jump until it is opaque. */
function isChatShown(): boolean {
  const chat = document.querySelector(`[data-testid="agent-chat-${AGENT_ID}"]`);
  if (chat?.getAttribute("aria-busy") !== "false") return false;
  return findChatList()?.checkVisibility({ opacityProperty: true }) === true;
}

/** How far each painted frame was from the newest message, from the first one showing the chat. */
async function recordShownDistances(frameCount: number): Promise<number[]> {
  const distances: number[] = [];
  await act(async () => {
    await expect
      .poll(
        async () => {
          await nextPaintedFrame();
          if (isChatShown()) distances.push(distanceFromNewestMessage());
          return distances.length;
        },
        { interval: 0 },
      )
      .toBeGreaterThanOrEqual(frameCount);
  });
  return distances;
}

describe("AgentPanel first visit to a chat with no local history", () => {
  async function openChatThenDeliverHistory() {
    await renderAgentPanel();
    await expect.element(page.getByTestId("message-input-root")).toBeVisible();
    await expect.element(page.getByTestId("agent-history-overlay")).toBeVisible();
    await deliverHistory(makeHistory());
    const distances = await recordShownDistances(30);
    expect(findChatList()!.scrollHeight).toBeGreaterThan(findChatList()!.clientHeight);
    return distances;
  }

  it("shows the newest message from the first frame with history", async () => {
    const distances = await openChatThenDeliverHistory();

    // Every frame, so a chat that opens short and then corrects itself fails too.
    expect(distances.filter((distance) => distance > 1)).toEqual([]);
    await expect.element(page.getByText(`Message ${HISTORY_LENGTH}`)).toBeInViewport();
  });

  // A list mounted before its messages has spent its initial placement by the time they arrive.
  // Only where it comes to rest counts here: a device's end pin is native code that a browser does
  // not run, so the frames before that say nothing about a phone.
  it.each(["android", "ios"])(
    "comes to rest at the newest message with the %s list",
    async (platform) => {
      setChatListPlatform(platform);
      const distances = await openChatThenDeliverHistory();

      expect(distances.at(-1)).toBeLessThanOrEqual(1);
      await expect.element(page.getByText(`Message ${HISTORY_LENGTH}`)).toBeInViewport();
    },
  );

  it("invites a first message only once the chat's empty history arrives", async () => {
    setChatListPlatform("android");
    await renderAgentPanel();
    await expect.element(page.getByTestId("agent-history-overlay")).toBeVisible();
    expect(page.getByText(EMPTY_CHAT_LINE).query()).toBeNull();

    await deliverHistory([]);

    await expect.element(page.getByText(EMPTY_CHAT_LINE)).toBeVisible();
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
      disconnectHost();
    });

    // Unlike the web list, the native one invites a first message even above a composer.
    setChatListPlatform("android");
    await renderAgentPanel();

    const placeholder = page.getByTestId("agent-history-offline");
    await expect.element(placeholder).toHaveTextContent("Reconnecting");
    await expect
      .element(page.getByTestId(`agent-chat-${AGENT_ID}`))
      .toHaveAttribute("aria-busy", "true");
    await expect.element(page.getByTestId("message-input-root")).toBeVisible();
    expect(page.getByTestId("agent-history-overlay").query()).toBeNull();
    expect(page.getByTestId("agent-reconnecting-toast").query()).toBeNull();
    // Nothing has loaded, so the chat must not claim to be empty.
    expect(page.getByText(EMPTY_CHAT_LINE).query()).toBeNull();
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
