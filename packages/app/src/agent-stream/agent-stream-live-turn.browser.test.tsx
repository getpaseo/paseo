import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n as testI18n } from "@/i18n/i18next";
import { AgentStreamView, type AgentStreamViewProps } from "@/agent-stream/view";
import type { ToastApi } from "@/components/toast-host";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import {
  appendSubmittedUserMessage,
  applyStreamEvent,
  removeSubmittedUserMessage,
  type StreamItem,
  type ToolCallItem,
  type UserMessageItem,
} from "@/types/stream";
import {
  dispatchComposerAgentMessage,
  type ComposerSendClient,
  type MessageSubmissionWriter,
} from "@/composer/actions";
import { useSessionStore } from "@/stores/session-store";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { DEFAULT_APP_SETTINGS, type ChatDisplay } from "@/hooks/use-settings";

void testI18n;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => vi.stubGlobal("React", React));

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

const noopToast: ToastApi = {
  show: () => () => {},
  copied: () => {},
  error: () => {},
};

const STREAM_FRAME_STYLE = { width: 760, height: 520 };
const SCROLLABLE_FRAME_STYLE = { width: 760, height: 420 };

function mountStream(node: ReactNode): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient();
  const focus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <CoreRegistriesProvider>
            <ToastApiProvider api={noopToast}>
              <PaneFocusProvider value={focus}>
                <View style={STREAM_FRAME_STYLE}>{node}</View>
                <FloatingPanelPortalHost />
              </PaneFocusProvider>
            </ToastApiProvider>
          </CoreRegistriesProvider>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
  return container;
}

afterEach(() => {
  localStorage.removeItem("@paseo:app-settings");
  if (root) {
    act(() => root.unmount());
  }
  queryClient?.clear();
  container?.remove();
});

function userPrompt(id: string, text: string): UserMessageItem {
  return {
    kind: "user_message",
    id,
    turnId: "turn-1",
    text,
    timestamp: new Date("2026-04-20T00:00:00.000Z"),
  };
}

function shellTool(id: string, command: string, output = "done"): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    turnId: "turn-1",
    timestamp: new Date("2026-04-20T00:00:01.000Z"),
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId: id,
        name: "Bash",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command,
          output,
        },
      },
    },
  };
}

function baseProps(
  agentId: string,
  streamItems: StreamItem[],
  streamHead: StreamItem[],
  isActive: boolean,
): AgentStreamViewProps {
  return {
    agentId,
    serverId: "host-a",
    context: {
      serverId: "host-a",
      id: agentId,
      status: isActive ? "running" : "idle",
      cwd: "/repo/app",
    },
    streamItems,
    streamHead,
    pendingPermissions: new Map(),
    turnPresentation: {
      isActive,
      isCancelling: false,
      startedAt: isActive ? new Date("2026-04-20T00:00:00.000Z") : null,
      turnId: isActive ? "turn-1" : null,
    },
    isAuthoritativeHistoryReady: true,
  };
}

describe("AgentStreamView live expanded turn rail", () => {
  beforeEach(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ chatDisplay: "collapseTurns", autoExpandReasoning: false }),
    );
  });

  it("mounts the live turn rail expanded as work arrives and collapses at bottom when the turn finishes", async () => {
    const prompt = userPrompt("u1", "Fix webhook timeout");
    const call1 = shellTool("c1", "cat src/webhooks.ts", "export const timeout = 5000;");
    const finalReply: StreamItem = {
      kind: "assistant_message",
      id: "final",
      messageId: "final",
      turnId: "turn-1",
      text: "Increased the webhook delivery timeout.",
      timestamp: new Date("2026-04-20T00:00:02.000Z"),
    };

    mountStream(<AgentStreamView {...baseProps("agent-live-1", [prompt, call1], [], true)} />);

    expect(container.querySelectorAll('[data-testid="turn-summary"]').length).toBe(1);
    expect(container.textContent).toContain("cat src/webhooks.ts");

    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <PortalProvider>
            <CoreRegistriesProvider>
              <ToastApiProvider api={noopToast}>
                <PaneFocusProvider
                  value={createPaneFocusContextValue({
                    isWorkspaceFocused: true,
                    isPaneFocused: true,
                  })}
                >
                  <View style={STREAM_FRAME_STYLE}>
                    <AgentStreamView
                      {...baseProps("agent-live-1", [prompt, call1, finalReply], [], false)}
                    />
                  </View>
                  <FloatingPanelPortalHost />
                </PaneFocusProvider>
              </ToastApiProvider>
            </CoreRegistriesProvider>
          </PortalProvider>
        </QueryClientProvider>,
      ),
    );

    expect(container.querySelectorAll('[data-testid="turn-summary"]').length).toBe(1);
    expect(container.textContent).not.toContain("cat src/webhooks.ts");
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Increased the webhook delivery timeout.");
    });
  });

  it("keeps the turn rail expanded on completion when the reader opened a tool call while live", async () => {
    const prompt = userPrompt("u1", "Fix webhook timeout");
    const call1 = shellTool("c1", "cat src/webhooks.ts", "WEBHOOK_RETRY_LIMIT=5");
    const finalReply: StreamItem = {
      kind: "assistant_message",
      id: "final",
      messageId: "final",
      turnId: "turn-1",
      text: "Updated retry limits.",
      timestamp: new Date("2026-04-20T00:00:02.000Z"),
    };

    const focus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
    mountStream(<AgentStreamView {...baseProps("agent-live-2", [prompt, call1], [], true)} />);

    // Open tool call c1 while the turn is still running.
    const toolButton = container.querySelector(
      '[data-testid="tool-call-badge"] [role="button"]',
    ) as HTMLElement;
    expect(toolButton).not.toBeNull();
    act(() => toolButton.click());
    expect(container.textContent).toContain("WEBHOOK_RETRY_LIMIT=5");

    // Turn completes: because the reader expanded c1, the turn rail stays open cleanly.
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <PortalProvider>
            <CoreRegistriesProvider>
              <ToastApiProvider api={noopToast}>
                <PaneFocusProvider value={focus}>
                  <View style={STREAM_FRAME_STYLE}>
                    <AgentStreamView
                      {...baseProps("agent-live-2", [prompt, call1, finalReply], [], false)}
                    />
                  </View>
                  <FloatingPanelPortalHost />
                </PaneFocusProvider>
              </ToastApiProvider>
            </CoreRegistriesProvider>
          </PortalProvider>
        </QueryClientProvider>,
      ),
    );

    expect(container.textContent).toContain("cat src/webhooks.ts");
    expect(container.textContent).toContain("WEBHOOK_RETRY_LIMIT=5");
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Updated retry limits.");
    });
  });

  it("honors manually collapsing the live turn rail while running", () => {
    const prompt = userPrompt("u1", "Fix webhook timeout");
    const call1 = shellTool("c1", "cat src/webhooks.ts");
    const call2 = shellTool("c2", "npm test");

    const focus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
    mountStream(<AgentStreamView {...baseProps("agent-live-3", [prompt, call1], [], true)} />);

    const summaryButton = container.querySelector(
      '[data-testid="turn-summary"] [role="button"]',
    ) as HTMLElement;
    expect(summaryButton).not.toBeNull();
    act(() => summaryButton.click());

    expect(container.textContent).not.toContain("cat src/webhooks.ts");

    // Another tool call arrives while live: stays collapsed because reader collapsed it.
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <PortalProvider>
            <CoreRegistriesProvider>
              <ToastApiProvider api={noopToast}>
                <PaneFocusProvider value={focus}>
                  <View style={STREAM_FRAME_STYLE}>
                    <AgentStreamView
                      {...baseProps("agent-live-3", [prompt, call1, call2], [], true)}
                    />
                  </View>
                  <FloatingPanelPortalHost />
                </PaneFocusProvider>
              </ToastApiProvider>
            </CoreRegistriesProvider>
          </PortalProvider>
        </QueryClientProvider>,
      ),
    );

    expect(container.textContent).not.toContain("cat src/webhooks.ts");
    expect(container.textContent).not.toContain("npm test");
  });

  it("renders a lone plan tool call with PlanCard rather than a plain tool badge", async () => {
    const prompt = userPrompt("u1", "Draft a plan to fix webhooks");
    const planTool: ToolCallItem = {
      kind: "tool_call",
      id: "plan-1",
      turnId: "turn-1",
      timestamp: new Date("2026-04-20T00:00:01.000Z"),
      payload: {
        source: "agent",
        data: {
          provider: "claude",
          callId: "plan-1",
          name: "plan_approval",
          status: "completed",
          error: null,
          detail: {
            type: "plan",
            text: "1. Tighten webhook timeout\n2. Add retry tests",
          },
        },
      },
    };

    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ chatDisplay: "collapseToolCalls", autoExpandReasoning: false }),
    );
    mountStream(<AgentStreamView {...baseProps("agent-plan-1", [prompt, planTool], [], false)} />);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="timeline-plan-card"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-testid="tool-call-badge"]')).toBeNull();
  });
});

describe("AgentStreamView completed turn collapse with a scrolled reader", () => {
  beforeEach(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ chatDisplay: "collapseTurns", autoExpandReasoning: false }),
    );
  });

  function historyTurns(count: number): StreamItem[] {
    const items: StreamItem[] = [];
    for (let i = 0; i < count; i += 1) {
      const turnId = `hist-turn-${i}`;
      items.push({
        kind: "user_message",
        id: `hist-u-${i}`,
        turnId,
        text: `Earlier prompt ${i}: please inspect module ${i} and report status.`,
        timestamp: new Date(Date.parse("2026-04-20T00:00:00.000Z") + i * 10000),
      });
      items.push({
        kind: "assistant_message",
        id: `hist-a-${i}`,
        messageId: `hist-a-${i}`,
        turnId,
        text: `Earlier reply ${i}: completed review of module ${i} with all checks passing.`,
        timestamp: new Date(Date.parse("2026-04-20T00:00:05.000Z") + i * 10000),
      });
    }
    return items;
  }

  function liveTurnItems() {
    const prompt = userPrompt("u-live", "Ship the release");
    const calls = [
      "gh pr merge 13145",
      "read archive file",
      "archive agent",
      "archive workspace",
    ].map((command, index) => shellTool(`c-live-${index}`, command));
    const finalReply: StreamItem = {
      kind: "assistant_message",
      id: "a-live-final",
      messageId: "a-live-final",
      turnId: "turn-1",
      text: "Merged the release and archived the workspace.",
      timestamp: new Date("2026-04-20T00:00:10.000Z"),
    };
    return { prompt, calls, finalReply };
  }

  function renderStream(props: AgentStreamViewProps) {
    const focus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <PortalProvider>
            <CoreRegistriesProvider>
              <ToastApiProvider api={noopToast}>
                <PaneFocusProvider value={focus}>
                  <View style={SCROLLABLE_FRAME_STYLE}>
                    <AgentStreamView {...props} />
                  </View>
                  <FloatingPanelPortalHost />
                </PaneFocusProvider>
              </ToastApiProvider>
            </CoreRegistriesProvider>
          </PortalProvider>
        </QueryClientProvider>,
      ),
    );
  }

  function mountScrollable(props: AgentStreamViewProps) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient();
    renderStream(props);
  }

  function nextFrames(count = 6) {
    return (async () => {
      for (let i = 0; i < count; i += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
    })();
  }

  function chatScroll(): HTMLElement {
    const el = container.querySelector('[data-testid="agent-chat-scroll"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  }

  function distanceFromBottom(scroll: HTMLElement) {
    return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
  }

  function scrollUpBy(scroll: HTMLElement, pixels: number) {
    act(() => {
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -pixels, bubbles: true }));
      scroll.scrollTop -= pixels;
      scroll.dispatchEvent(new Event("scroll"));
    });
  }

  function scrollToBottom(scroll: HTMLElement) {
    act(() => {
      scroll.scrollTop = scroll.scrollHeight;
      scroll.dispatchEvent(new Event("scroll"));
    });
  }

  function viewportTopOfFirstVisibleHistoryRow(scroll: HTMLElement) {
    const viewport = scroll.getBoundingClientRect();
    const rows = Array.from(container.querySelectorAll('[data-testid="user-message"]'));
    const visible = rows.find((row) => {
      const rect = row.getBoundingClientRect();
      return rect.top >= viewport.top && rect.bottom <= viewport.bottom;
    });
    expect(visible).toBeDefined();
    return { text: visible!.textContent, top: visible!.getBoundingClientRect().top - viewport.top };
  }

  const SHELL_COMMAND = "gh pr merge 13145";

  it("collapses the finished turn after the reader scrolled up 100px during the live turn", async () => {
    const history = historyTurns(12);
    const { prompt, calls, finalReply } = liveTurnItems();
    const agentId = "agent-scrolled-100";

    mountScrollable(baseProps(agentId, [...history, prompt, calls[0]], [], true));
    await nextFrames();
    expect(container.textContent).toContain(SHELL_COMMAND);
    const scroll = chatScroll();
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight + 200);

    scrollUpBy(scroll, 100);
    await nextFrames();
    renderStream(baseProps(agentId, [...history, prompt, ...calls], [], true));
    await nextFrames();
    const anchorBefore = viewportTopOfFirstVisibleHistoryRow(scroll);

    renderStream(baseProps(agentId, [...history, prompt, ...calls, finalReply], [], false));
    await nextFrames();

    expect(container.textContent).not.toContain(SHELL_COMMAND);
    const anchorAfter = viewportTopOfFirstVisibleHistoryRow(scroll);
    expect(anchorAfter.text).toBe(anchorBefore.text);
    expect(Math.abs(anchorAfter.top - anchorBefore.top)).toBeLessThanOrEqual(1);

    scrollToBottom(scroll);
    await nextFrames();
    expect(container.textContent).not.toContain(SHELL_COMMAND);
    expect(container.textContent).toContain("Merged the release and archived the workspace.");
  });

  it("collapses the finished turn after a 5px upward brush followed by tool calls that push past the scroll-to-bottom threshold", async () => {
    const history = historyTurns(12);
    const { prompt, calls, finalReply } = liveTurnItems();
    const agentId = "agent-scrolled-brush";

    mountScrollable(baseProps(agentId, [...history, prompt, calls[0]], [], true));
    await nextFrames();
    const scroll = chatScroll();

    scrollUpBy(scroll, 5);
    await nextFrames();
    expect(container.querySelector('[data-testid="scroll-to-bottom-button"]')).toBeNull();

    renderStream(baseProps(agentId, [...history, prompt, ...calls], [], true));
    await nextFrames();
    expect(distanceFromBottom(scroll)).toBeGreaterThan(64);

    renderStream(baseProps(agentId, [...history, prompt, ...calls, finalReply], [], false));
    await nextFrames();
    expect(container.textContent).not.toContain(SHELL_COMMAND);

    scrollToBottom(scroll);
    await nextFrames();
    expect(container.textContent).not.toContain(SHELL_COMMAND);
  });

  it("keeps the finished turn expanded when the reader opened a tool call while scrolled up", async () => {
    const history = historyTurns(12);
    const { prompt, calls, finalReply } = liveTurnItems();
    const agentId = "agent-scrolled-manual-call";

    mountScrollable(baseProps(agentId, [...history, prompt, calls[0]], [], true));
    await nextFrames();
    const toolButton = container.querySelector(
      '[data-testid="tool-call-badge"] [role="button"]',
    ) as HTMLElement;
    expect(toolButton).not.toBeNull();
    act(() => toolButton.click());

    scrollUpBy(chatScroll(), 100);
    await nextFrames();
    renderStream(baseProps(agentId, [...history, prompt, calls[0], finalReply], [], false));
    await nextFrames();

    expect(container.textContent).toContain(SHELL_COMMAND);
  });

  it("collapses the finished turn when the timeline is detached from the tail", async () => {
    const history = historyTurns(12);
    const { prompt, calls, finalReply } = liveTurnItems();
    const agentId = "agent-detached";

    mountScrollable(baseProps(agentId, [...history, prompt, calls[0]], [], true));
    await nextFrames();
    act(() => {
      const store = useSessionStore.getState();
      store.initializeSession("host-a", null, 0);
      store.setAgentTimelineHasNewer("host-a", new Map([[agentId, true]]));
    });
    await nextFrames();

    renderStream(baseProps(agentId, [...history, prompt, ...calls, finalReply], [], false));
    await nextFrames();

    expect(container.textContent).not.toContain(SHELL_COMMAND);
  });

  it("starts collapsed when the view is reused for a different agent", async () => {
    const history = historyTurns(2);
    const { prompt, calls, finalReply } = liveTurnItems();
    const items = [...history, prompt, calls[0], finalReply];

    mountScrollable(baseProps("agent-reuse-a", items, [], false));
    await nextFrames();
    expect(container.textContent).not.toContain(SHELL_COMMAND);

    const summaryButtons = Array.from(
      container.querySelectorAll('[data-testid="turn-summary"] [role="button"]'),
    ) as HTMLElement[];
    act(() => summaryButtons[summaryButtons.length - 1]!.click());
    expect(container.textContent).toContain(SHELL_COMMAND);

    renderStream(baseProps("agent-reuse-b", items, [], false));
    await nextFrames();
    expect(container.textContent).not.toContain(SHELL_COMMAND);
  });
});

describe("AgentStreamView optimistic steer footer geometry", () => {
  function mountWithDisplay(props: AgentStreamViewProps, chatDisplay: ChatDisplay) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient();
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_APP_SETTINGS,
      chatDisplay,
      autoExpandReasoning: false,
    });
    renderFrame(props);
  }

  function renderFrame(props: AgentStreamViewProps) {
    const focus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
    const tree = (
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <CoreRegistriesProvider>
            <ToastApiProvider api={noopToast}>
              <PaneFocusProvider value={focus}>
                <View style={STREAM_FRAME_STYLE}>
                  <AgentStreamView {...props} />
                </View>
                <FloatingPanelPortalHost />
              </PaneFocusProvider>
            </ToastApiProvider>
          </CoreRegistriesProvider>
        </PortalProvider>
      </QueryClientProvider>
    );
    act(() => root.render(tree));
  }

  function createDeferredSend() {
    let resolveSend!: () => void;
    let rejectSend!: (error: Error) => void;
    let markDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let sentMessageId = "";
    const client: ComposerSendClient = {
      sendAgentMessage: (_agentId, _text, options) => {
        sentMessageId = options.messageId;
        markDispatched();
        return new Promise<void>((resolve, reject) => {
          resolveSend = resolve;
          rejectSend = reject;
        });
      },
      uploadFile: async () => ({ requestId: "req-1", file: null, error: null }),
      getLastServerInfoMessage: () => null,
    };
    return {
      client,
      dispatched,
      messageId: () => sentMessageId,
      resolve: () => resolveSend(),
      reject: (error: Error) => rejectSend(error),
    };
  }

  function createStreamHarness(initialTail: StreamItem[]) {
    let tail = [...initialTail];
    let head: StreamItem[] = [];
    const submission: MessageSubmissionWriter = {
      begin: (_agentId, message) => {
        const next = appendSubmittedUserMessage({ tail, head, message });
        tail = next.tail;
        head = next.head;
      },
      accept: () => {},
      reject: (_agentId, clientMessageId) => {
        const next = removeSubmittedUserMessage({ tail, head, clientMessageId });
        tail = next.tail;
        head = next.head;
        return "rejected";
      },
    };
    return {
      submission,
      getTail: () => tail,
      getHead: () => head,
      applyCanonicalUser: (clientMessageId: string, text: string, turnId: string) => {
        const next = applyStreamEvent({
          tail,
          head,
          event: {
            type: "timeline",
            provider: "codex",
            turnId,
            item: {
              type: "user_message",
              text,
              clientMessageId,
              messageId: `server-${clientMessageId}`,
            },
          },
          timestamp: new Date("2026-04-20T00:00:05.000Z"),
        });
        tail = next.tail;
        head = next.head;
      },
    };
  }

  function waitForLayout() {
    return new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  }

  function relativeTop(el: Element): number {
    const scroll = container.querySelector('[data-testid="agent-chat-scroll"]');
    expect(scroll).not.toBeNull();
    return Math.round(
      el.getBoundingClientRect().top - scroll!.getBoundingClientRect().top + scroll!.scrollTop,
    );
  }

  function measureRows() {
    const footers = Array.from(container.querySelectorAll('[data-testid="turn-footer"]'));
    const users = Array.from(container.querySelectorAll('[data-testid="user-message"]'));
    return {
      footerTops: footers.map(relativeTop),
      userTops: users.map(relativeTop),
    };
  }

  function activeTurnItems(): StreamItem[] {
    return [
      userPrompt("u1", "Run the migration check"),
      {
        kind: "assistant_message",
        id: "a1",
        messageId: "a1",
        turnId: "turn-1",
        text: "Running the migration check now.",
        timestamp: new Date("2026-04-20T00:00:01.000Z"),
      },
      shellTool("c1", "npm run db:check", "checking..."),
    ];
  }

  it.each([
    {
      label: "non-steering provider mid-turn steer send",
      agentId: "agent-acp-steer",
      text: "Check staging instead",
      supportsActiveTurnSteering: false,
    },
    {
      label: "slash command mid-turn steer send on steering-capable provider",
      agentId: "agent-slash-steer",
      text: "/compact",
      supportsActiveTurnSteering: true,
    },
  ])(
    "renders CompletedTurnFooterRow immediately and reconciles into T2 with 0px shift on $label",
    async ({ agentId, text, supportsActiveTurnSteering }) => {
      const harness = createStreamHarness(activeTurnItems());
      const deferred = createDeferredSend();

      // Frame 1: running turn T1 with bottom RunningTurnFooter.
      mountWithDisplay(baseProps(agentId, harness.getTail(), harness.getHead(), true), "full");
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Running the migration check now.");
        expect(container.querySelector('[data-testid="turn-summary"]')).toBeNull();
      });
      await waitForLayout();
      const frame1 = measureRows();
      expect(frame1.footerTops).toHaveLength(1);
      expect(frame1.userTops).toHaveLength(1);

      // Frame 2: optimistic send before daemon ack.
      const sendPromise = dispatchComposerAgentMessage({
        client: deferred.client,
        agentId,
        text,
        attachments: [],
        uploadImages: async () => [],
        submission: harness.submission,
        activeTurnBehavior: "steer",
        activeTurnId: "turn-1",
        supportsActiveTurnSteering,
      });
      renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
      const frame2 = measureRows();
      // CompletedTurnFooterRow renders immediately in Frame 1's footer slot above User #2.
      expect(frame2.footerTops).toHaveLength(2);
      expect(frame2.userTops).toHaveLength(2);
      expect(frame2.footerTops[0]).toBe(frame1.footerTops[0]);
      expect(frame2.userTops[1]).toBeGreaterThan(frame2.footerTops[0]);
      expect(frame2.footerTops[1]).toBeGreaterThan(frame2.userTops[1]);

      // Frame 3: daemon falls back to turn replacement (turn-2).
      await deferred.dispatched;
      harness.applyCanonicalUser(deferred.messageId(), text, "turn-2");
      deferred.resolve();
      await sendPromise;
      renderFrame({
        ...baseProps(agentId, harness.getTail(), harness.getHead(), true),
        turnPresentation: {
          isActive: true,
          isCancelling: false,
          startedAt: new Date("2026-04-20T00:00:05.000Z"),
          turnId: "turn-2",
        },
      });
      const frame3 = measureRows();
      expect(frame3.footerTops).toEqual(frame2.footerTops);
      expect(frame3.userTops).toEqual(frame2.userTops);
    },
  );

  it("keeps steering-capable mid-turn prompt inside T1 with 0px shift on accepted same-turn steer", async () => {
    const agentId = "agent-steerable";
    const text = "Focus on the retry path too";
    const harness = createStreamHarness(activeTurnItems());
    const deferred = createDeferredSend();

    mountWithDisplay(baseProps(agentId, harness.getTail(), harness.getHead(), true), "full");
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Running the migration check now.");
      expect(container.querySelector('[data-testid="turn-summary"]')).toBeNull();
    });
    await waitForLayout();
    const frame1 = measureRows();
    expect(frame1.footerTops).toHaveLength(1);

    const sendPromise = dispatchComposerAgentMessage({
      client: deferred.client,
      agentId,
      text,
      attachments: [],
      uploadImages: async () => [],
      submission: harness.submission,
      activeTurnBehavior: "steer",
      activeTurnId: "turn-1",
      supportsActiveTurnSteering: true,
    });
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const frame2 = measureRows();
    // Same-turn steer: no completed footer above User #2; only the bottom running footer exists.
    expect(frame2.footerTops).toHaveLength(1);
    expect(frame2.userTops).toHaveLength(2);
    expect(frame2.footerTops[0]).toBeGreaterThan(frame2.userTops[1]);

    // Canonical user_message lands inside turn-1 -> 0px shift.
    await deferred.dispatched;
    harness.applyCanonicalUser(deferred.messageId(), text, "turn-1");
    deferred.resolve();
    await sendPromise;
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const frame3 = measureRows();
    expect(frame3.footerTops).toEqual(frame2.footerTops);
    expect(frame3.userTops).toEqual(frame2.userTops);
  });

  it("handles collapseTurns and failure rollback cleanly for non-steering mid-turn sends", async () => {
    const agentId = "agent-collapse-rollback";
    const text = "Try another approach";
    const harness = createStreamHarness([
      userPrompt("u1", "Run the migration check"),
      shellTool("c1", "npm run db:check", "checking..."),
      {
        kind: "assistant_message",
        id: "a1",
        messageId: "a1",
        turnId: "turn-1",
        text: "Running the migration check now.",
        timestamp: new Date("2026-04-20T00:00:02.000Z"),
      },
    ]);
    const deferred = createDeferredSend();

    // Frame 1: running turn T1 with expanded live rail.
    mountWithDisplay(
      baseProps(agentId, harness.getTail(), harness.getHead(), true),
      "collapseTurns",
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Running the migration check now.");
    });
    await waitForLayout();
    const frame1 = measureRows();
    expect(frame1.footerTops).toHaveLength(1);
    expect(container.textContent).toContain("npm run db:check");

    // Frame 2: optimistic send with supportsActiveTurnSteering: false folds T1 and places CompletedTurnFooterRow immediately.
    const sendPromise = dispatchComposerAgentMessage({
      client: deferred.client,
      agentId,
      text,
      attachments: [],
      uploadImages: async () => [],
      submission: harness.submission,
      activeTurnBehavior: "steer",
      activeTurnId: "turn-1",
      supportsActiveTurnSteering: false,
    });
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const frame2 = measureRows();
    expect(frame2.footerTops).toHaveLength(2);
    expect(frame2.userTops).toHaveLength(2);
    expect(container.textContent).not.toContain("npm run db:check");

    // Failure rollback: host rejects send -> optimistic User #2 is removed and RunningTurnFooter returns cleanly.
    await deferred.dispatched;
    const rejection = new Error("transport disconnected");
    deferred.reject(rejection);
    await expect(sendPromise).rejects.toBe(rejection);
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const afterRollback = measureRows();
    expect(afterRollback.footerTops).toHaveLength(1);
    expect(afterRollback.userTops).toHaveLength(1);
  });

  it("reconciles collapseTurns into T2 with 0px shift on non-steering mid-turn steer send", async () => {
    const agentId = "agent-collapse-reconcile";
    const text = "Check production metrics instead";
    const harness = createStreamHarness([
      userPrompt("u1", "Run the migration check"),
      shellTool("c1", "npm run db:check", "checking..."),
      {
        kind: "assistant_message",
        id: "a1",
        messageId: "a1",
        turnId: "turn-1",
        text: "Running the migration check now.",
        timestamp: new Date("2026-04-20T00:00:02.000Z"),
      },
    ]);
    const deferred = createDeferredSend();

    mountWithDisplay(
      baseProps(agentId, harness.getTail(), harness.getHead(), true),
      "collapseTurns",
    );
    expect(container.textContent).toContain("npm run db:check");

    const sendPromise = dispatchComposerAgentMessage({
      client: deferred.client,
      agentId,
      text,
      attachments: [],
      uploadImages: async () => [],
      submission: harness.submission,
      activeTurnBehavior: "steer",
      activeTurnId: "turn-1",
      supportsActiveTurnSteering: false,
    });
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const frame2 = measureRows();
    expect(frame2.footerTops).toHaveLength(2);
    expect(frame2.userTops).toHaveLength(2);
    expect(container.textContent).not.toContain("npm run db:check");

    await deferred.dispatched;
    harness.applyCanonicalUser(deferred.messageId(), text, "turn-2");
    deferred.resolve();
    await sendPromise;
    renderFrame({
      ...baseProps(agentId, harness.getTail(), harness.getHead(), true),
      turnPresentation: {
        isActive: true,
        isCancelling: false,
        startedAt: new Date("2026-04-20T00:00:05.000Z"),
        turnId: "turn-2",
      },
    });
    const frame3 = measureRows();
    expect(frame3.footerTops).toEqual(frame2.footerTops);
    expect(frame3.userTops).toEqual(frame2.userTops);
  });
});
