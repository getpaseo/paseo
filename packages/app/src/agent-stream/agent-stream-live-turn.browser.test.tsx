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
import type { StreamItem, ToolCallItem, UserMessageItem } from "@/types/stream";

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
