import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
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
      disconnectHost();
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
