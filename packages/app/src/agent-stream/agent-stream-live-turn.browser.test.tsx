import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { page } from "vitest/browser";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AccessAccountsSnapshot } from "@getpaseo/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n as testI18n } from "@/i18n/i18next";
import { AgentStreamView, type AgentStreamViewProps } from "@/agent-stream/view";
import { estimateInitialStreamItemHeight } from "@/agent-stream/initial-row-estimate";
import { useAccountDirectory } from "@/accounts";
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
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { connectHostRuntime, createConnectedHostClient } from "@/test/connected-host";
import { releasable } from "@/test/releasable";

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

const PANE_FOCUS = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });

function streamTree(node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={queryClient}>
      <PortalProvider>
        <CoreRegistriesProvider>
          <ToastApiProvider api={noopToast}>
            <PaneFocusProvider value={PANE_FOCUS}>
              <View style={STREAM_FRAME_STYLE}>{node}</View>
              <FloatingPanelPortalHost />
            </PaneFocusProvider>
          </ToastApiProvider>
        </CoreRegistriesProvider>
      </PortalProvider>
    </QueryClientProvider>
  );
}

function mountStream(node: ReactNode): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient();
  act(() => root.render(streamTree(node)));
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

function assistantReply(id: string, text: string): StreamItem {
  return {
    kind: "assistant_message",
    id,
    messageId: id,
    turnId: "turn-1",
    text,
    timestamp: new Date("2026-04-20T00:00:02.000Z"),
  };
}

function nextAnimationFrames(count = 6): Promise<void> {
  return (async () => {
    for (let i = 0; i < count; i += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  })();
}

/** Rect of the first text node containing `text`, in viewport coordinates. */
function rectOfText(text: string): DOMRect {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = node.textContent ?? "";
    const offset = value.indexOf(text);
    if (offset === -1) continue;
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, offset + text.length);
    return range.getBoundingClientRect();
  }
  throw new Error(`No text node contains "${text}"`);
}

/**
 * Runs `action` and samples `measure` right after the commit and after each of the following
 * animation frames, so a one-frame excursion shows up as a sample.
 */
async function sampleFrames<T>(action: () => void, measure: () => T, frames = 8): Promise<T[]> {
  const samples: T[] = [];
  action();
  samples.push(measure());
  for (let i = 0; i < frames; i += 1) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    samples.push(measure());
  }
  return samples;
}

describe("AgentStreamView flat live turn", () => {
  beforeEach(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ chatDisplay: "collapseTurns", autoExpandReasoning: false }),
    );
  });

  function renderLive(props: AgentStreamViewProps) {
    act(() => root.render(streamTree(<AgentStreamView {...props} />)));
  }

  it("keeps live turn rows stable as work arrives, folds Turn 1 once on steer, and keeps Turn 2 flat", async () => {
    const agentId = "agent-flat-steer";
    const prompt = userPrompt("u1", "Fix webhook timeout");
    const lead = assistantReply("a1", "Checking the webhook config first.");
    const steer: StreamItem = {
      ...userPrompt("u2", "Also check the retry limit"),
      timestamp: new Date("2026-04-20T00:00:04.000Z"),
    };
    const c1 = shellTool("c1", "cat src/webhooks.ts");
    const c2 = shellTool("c2", "npm test");
    const c3 = shellTool("c3", "rg retry src");
    const c4 = shellTool("c4", "rg timeout src");

    mountStream(<AgentStreamView {...baseProps(agentId, [prompt, c1, lead], [], true)} />);
    await nextAnimationFrames();
    const promptRect = rectOfText("Fix webhook timeout");
    const leadRect = rectOfText("Checking the webhook config first.");
    const measureEarlierRows = () => ({
      prompt: {
        left: rectOfText("Fix webhook timeout").left,
        top: rectOfText("Fix webhook timeout").top,
      },
      lead: {
        left: rectOfText("Checking the webhook config first.").left,
        top: rectOfText("Checking the webhook config first.").top,
      },
    });
    const baseline = measureEarlierRows();
    expect(baseline.prompt.left).toBe(promptRect.left);
    expect(baseline.lead.left).toBe(leadRect.left);

    const afterNextCall = await sampleFrames(
      () => renderLive(baseProps(agentId, [prompt, c1, lead, c2], [], true)),
      measureEarlierRows,
    );
    for (const sample of afterNextCall) {
      expect(sample).toEqual(baseline);
    }
    expect(container.querySelector('[data-testid="turn-summary"]')).toBeNull();

    // Sending a steered prompt starts visual Turn 2: Turn 1 folds once and Turn 2 stays flat.
    renderLive(baseProps(agentId, [prompt, c1, lead, c2, steer, c3], [], true));
    await nextAnimationFrames();
    expect(container.querySelectorAll('[data-testid="turn-summary"]').length).toBe(1);
    const steerRect = rectOfText("Also check the retry limit");
    expect(steerRect.left).toBeLessThanOrEqual(baseline.prompt.left + 1);
    const turn2Baseline = {
      promptLeft: rectOfText("Fix webhook timeout").left,
      steerLeft: steerRect.left,
      steerTop: steerRect.top,
    };
    const afterTurn2Work = await sampleFrames(
      () => renderLive(baseProps(agentId, [prompt, c1, lead, c2, steer, c3, c4], [], true)),
      () => ({
        promptLeft: rectOfText("Fix webhook timeout").left,
        steerLeft: rectOfText("Also check the retry limit").left,
        steerTop: rectOfText("Also check the retry limit").top,
      }),
    );
    for (const sample of afterTurn2Work) {
      expect(sample).toEqual(turn2Baseline);
    }
  });

  it("folds a finished turn once, from the same flat rows it ran as", async () => {
    const agentId = "agent-flat-fold";
    const prompt = userPrompt("u1", "Fix webhook timeout");
    const call1 = shellTool("c1", "cat src/webhooks.ts", "export const timeout = 5000;");
    const finalReply = assistantReply("final", "Increased the webhook delivery timeout.");

    mountStream(<AgentStreamView {...baseProps(agentId, [prompt, call1], [], true)} />);
    expect(container.querySelector('[data-testid="turn-summary"]')).toBeNull();
    expect(container.textContent).toContain("cat src/webhooks.ts");

    renderLive(baseProps(agentId, [prompt, call1, finalReply], [], false));

    expect(container.querySelectorAll('[data-testid="turn-summary"]').length).toBe(1);
    expect(container.textContent).not.toContain("cat src/webhooks.ts");
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Increased the webhook delivery timeout.");
    });
  });

  it("leaves a turn as it ran when the reader had a tool call open at turn end", async () => {
    const agentId = "agent-flat-open-call";
    const prompt = userPrompt("u1", "Fix webhook timeout");
    const call1 = shellTool("c1", "cat src/webhooks.ts", "WEBHOOK_RETRY_LIMIT=5");
    const finalReply = assistantReply("final", "Updated retry limits.");

    mountStream(<AgentStreamView {...baseProps(agentId, [prompt, call1], [], true)} />);
    const toolButton = container.querySelector(
      '[data-testid="tool-call-badge"] [role="button"]',
    ) as HTMLElement;
    expect(toolButton).not.toBeNull();
    act(() => toolButton.click());
    await nextAnimationFrames();
    expect(container.textContent).toContain("WEBHOOK_RETRY_LIMIT=5");
    const measure = () => ({
      prompt: rectOfText("Fix webhook timeout").top,
      call: rectOfText("cat src/webhooks.ts").top,
      callLeft: rectOfText("cat src/webhooks.ts").left,
      output: rectOfText("WEBHOOK_RETRY_LIMIT=5").top,
      outputLeft: rectOfText("WEBHOOK_RETRY_LIMIT=5").left,
    });
    const baseline = measure();

    const samples = await sampleFrames(
      () => renderLive(baseProps(agentId, [prompt, call1, finalReply], [], false)),
      measure,
    );

    for (const sample of samples) expect(sample).toEqual(baseline);
    expect(container.querySelector('[data-testid="turn-summary"]')).toBeNull();
  });

  it("keeps a running segment unfolded when steered in the same runtime turn with a tool open", async () => {
    const agentId = "agent-flat-open-steer";
    const prompt = userPrompt("u1", "Fix webhook timeout");
    const call1 = shellTool("c1", "cat src/webhooks.ts", "WEBHOOK_RETRY_LIMIT=5");
    const lead = assistantReply("a1", "Checking the webhook config first.");
    const steer: StreamItem = {
      ...userPrompt("u2", "Also check the retry limit"),
      timestamp: new Date("2026-04-20T00:00:04.000Z"),
    };
    const call2 = shellTool("c2", "rg retry src", "retry=3");

    mountStream(<AgentStreamView {...baseProps(agentId, [prompt, call1, lead], [], true)} />);
    const toolButton = container.querySelector(
      '[data-testid="tool-call-badge"] [role="button"]',
    ) as HTMLElement;
    expect(toolButton).not.toBeNull();
    act(() => toolButton.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("WEBHOOK_RETRY_LIMIT=5");
    });

    // Steer with a second prompt sharing turn-1: segment 1 must stay unfolded with call1 open.
    renderLive(baseProps(agentId, [prompt, call1, lead, steer, call2], [], true));
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Also check the retry limit");
    });
    expect(container.textContent).toContain("WEBHOOK_RETRY_LIMIT=5");
    expect(container.querySelector('[data-testid="turn-summary"]')).toBeNull();
  });

  it("keeps a promptless steered segment unfolded after loading its original prompt, and folds the steered segment on finish", async () => {
    const agentId = "agent-flat-open-promptless-steer";
    const prompt = userPrompt("u1", "Fix webhook timeout");
    const call1 = shellTool("c1", "cat src/webhooks.ts", "WEBHOOK_RETRY_LIMIT=5");
    const lead = assistantReply("a1", "Checking the webhook config first.");
    const steer: StreamItem = {
      ...userPrompt("u2", "Also check the retry limit"),
      timestamp: new Date("2026-04-20T00:00:04.000Z"),
    };
    const call2 = shellTool("c2", "rg retry src", "retry=3");
    const finalReply = assistantReply("a2", "Verified both settings.");

    // Start without the opening prompt (split live turn) and open call1.
    mountStream(<AgentStreamView {...baseProps(agentId, [call1, lead], [], true)} />);
    const toolButton = container.querySelector(
      '[data-testid="tool-call-badge"] [role="button"]',
    ) as HTMLElement;
    expect(toolButton).not.toBeNull();
    act(() => toolButton.click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("WEBHOOK_RETRY_LIMIT=5");
    });

    // Steer within the same runtime turn while the opening prompt is still off-page.
    renderLive(baseProps(agentId, [call1, lead, steer, call2], [], true));
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Also check the retry limit");
    });
    expect(container.textContent).toContain("WEBHOOK_RETRY_LIMIT=5");
    expect(container.querySelector('[data-testid="turn-summary"]')).toBeNull();

    // Load the original prompt and finish the turn: segment 1 stays unfolded with call1 open,
    // while steered segment 2 folds cleanly behind its summary.
    renderLive(baseProps(agentId, [prompt, call1, lead, steer, call2, finalReply], [], false));
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Fix webhook timeout");
      expect(container.textContent).toContain("Verified both settings.");
    });
    expect(container.textContent).toContain("WEBHOOK_RETRY_LIMIT=5");
    expect(container.querySelectorAll('[data-testid="turn-summary"]').length).toBe(1);
  });

  it("leaves a turn as it ran when the reader had a tool group open at turn end", async () => {
    const agentId = "agent-flat-open-group";
    const prompt = userPrompt("u1", "Fix webhook timeout");
    const call1 = shellTool("c1", "cat src/webhooks.ts", "WEBHOOK_RETRY_LIMIT=5");
    const call2 = shellTool("c2", "npm test", "all green");
    const finalReply = assistantReply("final", "Updated retry limits.");

    mountStream(<AgentStreamView {...baseProps(agentId, [prompt, call1, call2], [], true)} />);
    const groupButton = container.querySelector(
      '[data-testid="tool-call-group"] [role="button"]',
    ) as HTMLElement;
    expect(groupButton).not.toBeNull();
    act(() => groupButton.click());
    await nextAnimationFrames();
    expect(container.textContent).toContain("npm test");
    const measure = () => ({
      prompt: rectOfText("Fix webhook timeout").top,
      second: rectOfText("npm test").top,
      secondLeft: rectOfText("npm test").left,
    });
    const baseline = measure();

    const samples = await sampleFrames(
      () => renderLive(baseProps(agentId, [prompt, call1, call2, finalReply], [], false)),
      measure,
    );

    for (const sample of samples) expect(sample).toEqual(baseline);
    expect(container.querySelector('[data-testid="turn-summary"]')).toBeNull();
  });

  function mountMcpApproval(overrides: Partial<AgentPermissionRequest> = {}) {
    const props = baseProps("agent-mcp", [userPrompt("u1", "Show my agents")], [], true);
    props.pendingPermissions.set("approval", {
      key: "approval",
      agentId: props.agentId,
      request: {
        id: "approval",
        provider: "codex",
        kind: "tool",
        name: "paseo.list_agents",
        mcp: { server: "paseo", tool: "list_agents" },
        title: "MCP approval: paseo",
        description: "Allow Paseo to list agents?",
        input: { mode: "form", requestedSchema: { type: "object" }, url: null },
        actions: [
          { id: "deny", label: "Deny", behavior: "deny" },
          { id: "mcp_persist_session", label: "Allow for this session", behavior: "allow" },
          { id: "mcp_persist_always", label: "Always allow", behavior: "allow" },
          { id: "allow_once", label: "Allow once", behavior: "allow" },
        ],
        ...overrides,
      },
    });
    mountStream(<AgentStreamView {...props} />);
  }

  it("omits the empty Codex MCP form while keeping the tool and approval choices", () => {
    mountMcpApproval();
    expect(container.textContent).toContain("List agents");
    expect(container.textContent).toContain("Allow Paseo to list agents?");
    const choices = container.querySelectorAll(
      '[data-testid^="permission-request-"][role="button"]',
    );
    expect(Array.from(choices, (button) => button.textContent)).toEqual([
      "Deny",
      "Allow for this session",
      "Always allow",
      "Allow once",
    ]);
    expect(container.textContent).not.toContain("Input");
    expect(container.textContent).not.toContain("requestedSchema");
    expect(container.textContent).not.toContain("No additional details available");
  });

  it("omits an empty openai/form with explicit empty properties", () => {
    mountMcpApproval({
      input: {
        mode: "openai/form",
        requestedSchema: { type: "object", properties: {} },
        url: null,
      },
    });
    expect(container.textContent).not.toContain("Input");
  });

  it.each([
    { arguments: { limit: 10 } },
    { requestedSchema: { type: "object", properties: { name: { type: "string" } } } },
    { url: "https://example.org/approve" },
  ])("keeps meaningful Codex MCP input visible for %j", (extra) => {
    const input = { mode: "form", requestedSchema: { type: "object" }, url: null, ...extra };
    mountMcpApproval({ input });
    expect(container.textContent).toContain(JSON.stringify(input, null, 2));
  });

  it("keeps explicit tool details even when the approval form is empty", () => {
    mountMcpApproval({ detail: { type: "unknown", input: { limit: 20 }, output: null } });
    expect(container.textContent).toContain('"limit": 20');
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

  function viewportRelativeBottom(scroll: HTMLElement, text: string) {
    return rectOfText(text).bottom - scroll.getBoundingClientRect().top;
  }

  function runningTurnWithMidReply() {
    const { prompt, calls, finalReply } = liveTurnItems();
    const midReply: StreamItem = {
      kind: "assistant_message",
      id: "a-live-mid",
      messageId: "a-live-mid",
      turnId: "turn-1",
      text: "The merge needs the archive step first.",
      timestamp: new Date("2026-04-20T00:00:05.000Z"),
    };
    return {
      prompt,
      finalReply,
      running: [prompt, calls[0]!, calls[1]!, midReply, calls[2]!, calls[3]!, finalReply],
    };
  }

  it("holds the final reply still through the running to completed fold while following the end", async () => {
    const history = historyTurns(12);
    const { running, finalReply } = runningTurnWithMidReply();
    const agentId = "agent-fold-following";
    const finalText = "Merged the release and archived the workspace.";

    mountScrollable(baseProps(agentId, [...history, ...running], [], true));
    await nextFrames();
    const scroll = chatScroll();
    scrollToBottom(scroll);
    await nextFrames();
    expect(finalReply.kind).toBe("assistant_message");
    const baseline = viewportRelativeBottom(scroll, finalText);

    const samples = await sampleFrames(
      () => renderStream(baseProps(agentId, [...history, ...running], [], false)),
      () => viewportRelativeBottom(scroll, finalText),
    );

    expect(container.querySelectorAll('[data-testid="turn-summary"]').length).toBeGreaterThan(0);
    expect(container.textContent).not.toContain(SHELL_COMMAND);
    for (const sample of samples) expect(Math.abs(sample - baseline)).toBeLessThanOrEqual(1);
  });

  it("holds the history row above the turn still on every frame of the fold while scrolled up", async () => {
    const history = historyTurns(12);
    const { running } = runningTurnWithMidReply();
    const agentId = "agent-fold-scrolled-up";

    mountScrollable(baseProps(agentId, [...history, ...running], [], true));
    await nextFrames();
    const scroll = chatScroll();
    scrollUpBy(scroll, 400);
    await nextFrames();
    const anchor = viewportTopOfFirstVisibleHistoryRow(scroll);
    const measure = () => {
      const row = Array.from(container.querySelectorAll('[data-testid="user-message"]')).find(
        (candidate) => candidate.textContent === anchor.text,
      );
      return row!.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    };

    const samples = await sampleFrames(
      () => renderStream(baseProps(agentId, [...history, ...running], [], false)),
      measure,
    );

    expect(container.textContent).not.toContain(SHELL_COMMAND);
    for (const sample of samples) expect(Math.abs(sample - anchor.top)).toBeLessThanOrEqual(1);
  });

  it("lands on the turn's prompt when the fold removes the row the scrolled-up reader was on", async () => {
    const history = historyTurns(12);
    const { running } = runningTurnWithMidReply();
    const agentId = "agent-fold-reading-folded";

    mountScrollable(baseProps(agentId, [...history, ...running], [], true));
    await nextFrames();
    const scroll = chatScroll();
    // An intermediate message of the running turn is in view; the fold removes it.
    scrollUpBy(scroll, 120);
    await nextFrames();
    expect(container.textContent).toContain("The merge needs the archive step first.");

    const samples = await sampleFrames(
      () => renderStream(baseProps(agentId, [...history, ...running], [], false)),
      () => {
        const viewport = scroll.getBoundingClientRect();
        const rect = rectOfText("Ship the release");
        return { top: rect.top - viewport.top, bottom: rect.bottom - viewport.top };
      },
    );

    expect(container.textContent).not.toContain("The merge needs the archive step first.");
    const settled = samples.at(-1)!;
    expect(settled.top).toBeGreaterThanOrEqual(-1);
    expect(settled.bottom).toBeLessThanOrEqual(scroll.clientHeight);
  });

  it("collapses the finished turn after a 5px upward brush followed by tool calls that push past the scroll-to-bottom threshold", async () => {
    const history = historyTurns(12);
    const { prompt, calls, finalReply } = liveTurnItems();
    const midReply = runningTurnWithMidReply().running[3]!;
    const agentId = "agent-scrolled-brush";

    mountScrollable(baseProps(agentId, [...history, prompt, calls[0]], [], true));
    await nextFrames();
    const scroll = chatScroll();

    scrollUpBy(scroll, 5);
    await nextFrames();
    expect(container.querySelector('[data-testid="scroll-to-bottom-button"]')).toBeNull();

    const work = [calls[0]!, midReply, ...calls.slice(1)];
    renderStream(baseProps(agentId, [...history, prompt, ...work], [], true));
    await nextFrames();
    expect(distanceFromBottom(scroll)).toBeGreaterThan(64);

    renderStream(baseProps(agentId, [...history, prompt, ...work, finalReply], [], false));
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
      store.applyDiscardedTimelineResponse("host-a", agentId, {
        newer: true,
        synchronized: false,
        acknowledgedClientMessageIds: [],
      });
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

  it("holds each per-stretch summary trigger in place when expanded and collapsed independently", async () => {
    const history = historyTurns(10);
    const prompt = userPrompt("u-multi", "Audit the failure and update the plan file");
    const stretchOneCall = shellTool("c-stretch-1", "git log -n 3", "commit 1\ncommit 2\ncommit 3");
    const stretchOneNarration = assistantReply("a-narration", "Checking the config first.");
    const stretchOneCall2 = shellTool("c-stretch-1b", "cat package.json", '{"name":"paseo"}');
    const substantiveReply = assistantReply(
      "a-substantive",
      "## Root Cause Analysis\n\n" +
        "Confirmed the collapse root cause and listed every step needed to fix it cleanly. ".repeat(
          8,
        ),
    );
    const stretchTwoCall = shellTool("c-stretch-2", "echo updated > plan.txt", "updated");
    const closingLine = assistantReply(
      "a-closing",
      "The plan file now records the work list above.",
    );
    const items = [
      ...history,
      prompt,
      stretchOneCall,
      stretchOneNarration,
      stretchOneCall2,
      substantiveReply,
      stretchTwoCall,
      closingLine,
    ];

    mountScrollable(baseProps("agent-multi-stretch-hold", items, [], false));
    await nextFrames();

    const scroll = chatScroll();
    // Scroll slightly above the bottom so both per-stretch summary buttons are inside the viewport.
    scrollUpBy(scroll, 40);
    await nextFrames();

    const summaryButtons = () =>
      Array.from(
        container.querySelectorAll('[data-testid="turn-summary"] [role="button"]'),
      ) as HTMLElement[];
    expect(summaryButtons()).toHaveLength(2);
    expect(container.textContent).toContain("Root Cause Analysis");
    expect(container.textContent).toContain("The plan file now records the work list above.");
    expect(container.textContent).not.toContain("git log -n 3");
    expect(container.textContent).not.toContain("echo updated > plan.txt");

    const topInViewport = (el: HTMLElement) =>
      el.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    const clickSummary = (index: number) => () => {
      act(() => {
        summaryButtons()[index]!.click();
      });
    };

    // Expand stretch 1 independently: stretch 1 trigger stays anchored, stretch 2 stays collapsed.
    const firstTopBefore = topInViewport(summaryButtons()[0]!);
    const firstExpandSamples = await sampleFrames(clickSummary(0), () =>
      topInViewport(summaryButtons()[0]!),
    );
    expect(container.textContent).toContain("git log -n 3");
    expect(container.textContent).toContain("Checking the config first.");
    expect(container.textContent).not.toContain("echo updated > plan.txt");
    for (const sample of firstExpandSamples) {
      expect(Math.abs(sample - firstTopBefore)).toBeLessThanOrEqual(1);
    }

    // Collapse stretch 1 and expand stretch 2 independently: stretch 2 trigger stays anchored.
    const firstCollapseSamples = await sampleFrames(clickSummary(0), () =>
      topInViewport(summaryButtons()[0]!),
    );
    expect(container.textContent).not.toContain("git log -n 3");
    for (const sample of firstCollapseSamples) {
      expect(Math.abs(sample - firstTopBefore)).toBeLessThanOrEqual(1);
    }

    const secondTopBefore = topInViewport(summaryButtons()[1]!);
    const secondExpandSamples = await sampleFrames(clickSummary(1), () =>
      topInViewport(summaryButtons()[1]!),
    );
    expect(container.textContent).toContain("echo updated > plan.txt");
    expect(container.textContent).not.toContain("git log -n 3");
    for (const sample of secondExpandSamples) {
      expect(Math.abs(sample - secondTopBefore)).toBeLessThanOrEqual(1);
    }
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
      isRelayed: false,
      sendAgentMessage: (_agentId, _text, options) => {
        sentMessageId = options.messageId;
        markDispatched();
        return new Promise<void>((resolve, reject) => {
          resolveSend = resolve;
          rejectSend = reject;
        });
      },
      switchAgentProvider: () => Promise.reject(new Error("Unexpected provider switch")),
      switchAgentProviderAndSendLegacy: () =>
        Promise.reject(new Error("Unexpected provider switch")),
      listAgentQueue: async () => ({ items: [] }),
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

  function createStreamHarness(initialTail: StreamItem[], initialHead: StreamItem[] = []) {
    let tail = [...initialTail];
    let head = [...initialHead];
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
      applyAssistantChunk: (text: string, messageId: string, turnId: string) => {
        const next = applyStreamEvent({
          tail,
          head,
          event: {
            type: "timeline",
            provider: "codex",
            turnId,
            item: {
              type: "assistant_message",
              text,
              messageId,
            },
          },
          timestamp: new Date("2026-04-20T00:00:06.000Z"),
          source: "live",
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
    const assistants = Array.from(container.querySelectorAll('[data-testid="assistant-message"]'));
    const tools = Array.from(container.querySelectorAll('[data-testid="tool-call-badge"]'));
    return {
      footerTops: footers.map(relativeTop),
      userTops: users.map(relativeTop),
      assistantTops: assistants.map(relativeTop),
      toolTops: tools.map(relativeTop),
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
      label: "AGY normal active turn replace (T1 -> T2)",
      agentId: "agent-agy-replace",
      text: "Check staging instead",
      canonicalTurnId: "turn-2",
    },
    {
      label: "accepted mid-turn steer (same runtime T1)",
      agentId: "agent-accepted-steer",
      text: "Focus on the retry path too",
      canonicalTurnId: "turn-1",
    },
    {
      label: "rejected steer / slash command (T1 -> T2)",
      agentId: "agent-slash-steer",
      text: "/compact",
      canonicalTurnId: "turn-2",
    },
  ])(
    "holds every row above User #2 at 0px shift across Frame 0 -> Frame 1 -> Frame 2/3 on $label",
    async ({ agentId, text, canonicalTurnId }) => {
      const harness = createStreamHarness(activeTurnItems());
      const deferred = createDeferredSend();

      // Frame 0: running turn T1 with bottom RunningTurnFooter.
      mountWithDisplay(baseProps(agentId, harness.getTail(), harness.getHead(), true), "full");
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Running the migration check now.");
        expect(container.querySelector('[data-testid="turn-summary"]')).toBeNull();
      });
      await waitForLayout();
      const frame0 = measureRows();
      expect(frame0.footerTops).toHaveLength(1);
      expect(frame0.userTops).toHaveLength(1);
      expect(frame0.assistantTops).toHaveLength(1);
      expect(frame0.toolTops).toHaveLength(1);

      // Frame 1: optimistic send before daemon ack (no guessed turnId).
      const sendPromise = dispatchComposerAgentMessage({
        client: deferred.client,
        agentId,
        text,
        attachments: [],
        uploadImages: async () => [],
        submission: harness.submission,
        activeTurnBehavior: "steer",
      });
      renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
      const frame1 = measureRows();
      // Every row above User #2 (User #1, Assistant #1, Tool #1, Turn 1 footer) holds 0px shift.
      expect(frame1.footerTops).toHaveLength(2);
      expect(frame1.userTops).toHaveLength(2);
      expect(frame1.userTops[0]).toBe(frame0.userTops[0]);
      expect(frame1.assistantTops[0]).toBe(frame0.assistantTops[0]);
      expect(frame1.toolTops[0]).toBe(frame0.toolTops[0]);
      expect(frame1.footerTops[0]).toBe(frame0.footerTops[0]);
      expect(frame1.userTops[1]).toBeGreaterThan(frame1.footerTops[0]);
      expect(frame1.footerTops[1]).toBeGreaterThan(frame1.userTops[1]);

      // Frame 2/3: canonical user_message arrives (whether T1 steer or T2 replace) -> 0px shift.
      await deferred.dispatched;
      harness.applyCanonicalUser(deferred.messageId(), text, canonicalTurnId);
      deferred.resolve();
      await sendPromise;
      renderFrame({
        ...baseProps(agentId, harness.getTail(), harness.getHead(), true),
        turnPresentation: {
          isActive: true,
          isCancelling: false,
          startedAt: new Date("2026-04-20T00:00:05.000Z"),
          turnId: canonicalTurnId,
        },
      });
      const frame2 = measureRows();
      expect(frame2.userTops).toEqual(frame1.userTops);
      expect(frame2.assistantTops).toEqual(frame1.assistantTops);
      expect(frame2.toolTops).toEqual(frame1.toolTops);
      expect(frame2.footerTops).toEqual(frame1.footerTops);
    },
  );

  it("keeps Turn 1 rows and footer at 0px shift when late A1 chunks arrive after User #2", async () => {
    const agentId = "agent-late-a1-chunk";
    const text = "Switch to staging logs";
    const harness = createStreamHarness(
      [userPrompt("u1", "Run the migration check")],
      [
        {
          kind: "assistant_message",
          id: "a1",
          messageId: "a1",
          turnId: "turn-1",
          text: "First paragraph from Turn 1.",
          timestamp: new Date("2026-04-20T00:00:01.000Z"),
        },
      ],
    );
    const deferred = createDeferredSend();

    // Frame 0: A1 streaming in head.
    mountWithDisplay(baseProps(agentId, harness.getTail(), harness.getHead(), true), "full");
    await vi.waitFor(() => {
      expect(container.textContent).toContain("First paragraph from Turn 1.");
    });
    await waitForLayout();
    const frame0 = measureRows();
    expect(frame0.footerTops).toHaveLength(1);

    // Frame 1: optimistic User #2 closes Turn 1 visually right below A1.
    const sendPromise = dispatchComposerAgentMessage({
      client: deferred.client,
      agentId,
      text,
      attachments: [],
      uploadImages: async () => [],
      submission: harness.submission,
      activeTurnBehavior: "steer",
    });
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const frame1 = measureRows();
    expect(frame1.footerTops).toHaveLength(2);
    expect(frame1.userTops[0]).toBe(frame0.userTops[0]);
    expect(frame1.assistantTops[0]).toBe(frame0.assistantTops[0]);
    expect(frame1.footerTops[0]).toBe(frame0.footerTops[0]);

    // Frame 2: late A1 chunk with same messageId & turnId lands BELOW User #2, not above Turn 1's footer.
    harness.applyAssistantChunk("\n\nLate chunk that must stay below User #2.", "a1", "turn-1");
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const frame2 = measureRows();
    expect(frame2.userTops).toEqual(frame1.userTops);
    expect(frame2.assistantTops[0]).toBe(frame1.assistantTops[0]);
    expect(frame2.footerTops[0]).toBe(frame1.footerTops[0]);
    expect(frame2.assistantTops).toHaveLength(2);
    expect(frame2.assistantTops[1]).toBeGreaterThan(frame2.userTops[1]);

    // Frame 3: canonical User #2 acknowledgment keeps User #2 in place (0px shift on every row).
    await deferred.dispatched;
    harness.applyCanonicalUser(deferred.messageId(), text, "turn-1");
    deferred.resolve();
    await sendPromise;
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const frame3 = measureRows();
    expect(frame3.userTops).toEqual(frame2.userTops);
    expect(frame3.assistantTops).toEqual(frame2.assistantTops);
    expect(frame3.footerTops[0]).toBe(frame2.footerTops[0]);
  });

  it("holds every Turn 1 row at 0px shift across idle send and canonical turn start", async () => {
    const agentId = "agent-idle-send";
    const text = "Now inspect the cache";
    const harness = createStreamHarness(activeTurnItems());
    const deferred = createDeferredSend();

    // Frame 0: idle T1 with settled CompletedTurnFooterRow.
    mountWithDisplay(baseProps(agentId, harness.getTail(), harness.getHead(), false), "full");
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Running the migration check now.");
    });
    await waitForLayout();
    const frame0 = measureRows();
    expect(frame0.footerTops).toHaveLength(1);
    expect(frame0.userTops).toHaveLength(1);

    // Frame 1: optimistic send transitions Turn 1 footer from auxiliary -> inline at same y.
    const sendPromise = dispatchComposerAgentMessage({
      client: deferred.client,
      agentId,
      text,
      attachments: [],
      uploadImages: async () => [],
      submission: harness.submission,
      activeTurnBehavior: "steer",
    });
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const frame1 = measureRows();
    expect(frame1.footerTops).toHaveLength(2);
    expect(frame1.userTops[0]).toBe(frame0.userTops[0]);
    expect(frame1.assistantTops[0]).toBe(frame0.assistantTops[0]);
    expect(frame1.toolTops[0]).toBe(frame0.toolTops[0]);
    expect(frame1.footerTops[0]).toBe(frame0.footerTops[0]);

    // Frame 2: canonical user_message (turn-2) settles at exact same positions.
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
    const frame2 = measureRows();
    expect(frame2.userTops).toEqual(frame1.userTops);
    expect(frame2.assistantTops).toEqual(frame1.assistantTops);
    expect(frame2.toolTops).toEqual(frame1.toolTops);
    expect(frame2.footerTops).toEqual(frame1.footerTops);
  });

  it("handles collapseTurns and failure rollback cleanly on mid-turn send", async () => {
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

    // Frame 0: running turn T1 with expanded live rail.
    mountWithDisplay(
      baseProps(agentId, harness.getTail(), harness.getHead(), true),
      "collapseTurns",
    );
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Running the migration check now.");
    });
    await waitForLayout();
    const frame0 = measureRows();
    expect(frame0.footerTops).toHaveLength(1);
    expect(container.textContent).toContain("npm run db:check");

    // Frame 1: optimistic send immediately folds T1 and places CompletedTurnFooterRow above User #2.
    const sendPromise = dispatchComposerAgentMessage({
      client: deferred.client,
      agentId,
      text,
      attachments: [],
      uploadImages: async () => [],
      submission: harness.submission,
      activeTurnBehavior: "steer",
    });
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const frame1 = measureRows();
    expect(frame1.footerTops).toHaveLength(2);
    expect(frame1.userTops).toHaveLength(2);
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

  it.each([
    {
      label: "accepted steer (turn-1)",
      agentId: "agent-collapse-steer",
      canonicalTurnId: "turn-1",
    },
    {
      label: "turn replacement (turn-2)",
      agentId: "agent-collapse-replace",
      canonicalTurnId: "turn-2",
    },
  ])("reconciles collapseTurns with 0px shift on $label", async ({ agentId, canonicalTurnId }) => {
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
    });
    renderFrame(baseProps(agentId, harness.getTail(), harness.getHead(), true));
    const frame1 = measureRows();
    expect(frame1.footerTops).toHaveLength(2);
    expect(frame1.userTops).toHaveLength(2);
    expect(container.textContent).not.toContain("npm run db:check");

    await deferred.dispatched;
    harness.applyCanonicalUser(deferred.messageId(), text, canonicalTurnId);
    deferred.resolve();
    await sendPromise;
    renderFrame({
      ...baseProps(agentId, harness.getTail(), harness.getHead(), true),
      turnPresentation: {
        isActive: true,
        isCancelling: false,
        startedAt: new Date("2026-04-20T00:00:05.000Z"),
        turnId: canonicalTurnId,
      },
    });
    const frame2 = measureRows();
    expect(frame2.userTops).toEqual(frame1.userTops);
    expect(frame2.assistantTops).toEqual(frame1.assistantTops);
    expect(frame2.footerTops).toEqual(frame1.footerTops);
  });

  it("passes the resolved absolute directory path when opening an inline directory link", async () => {
    const onOpenWorkspaceDirectory = vi.fn();
    useSessionStore.getState().clearSession("host-a");
    useSessionStore.getState().initializeSession("host-a", {
      listDirectory: async (_cwd: string, path: string) => ({ path, entries: [] }),
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    } as unknown as DaemonClient);

    try {
      mountStream(
        <AgentStreamView
          {...baseProps(
            "agent-inline-dir",
            [assistantReply("a1", "Check [src/](src/)")],
            [],
            false,
          )}
          onOpenWorkspaceDirectory={onOpenWorkspaceDirectory}
        />,
      );

      const link = page.getByRole("link", { name: "src/" });
      await expect.element(link).toBeVisible();
      await link.click();

      await vi.waitFor(() => {
        expect(onOpenWorkspaceDirectory).toHaveBeenCalledWith("/repo/app/src");
      });
    } finally {
      useSessionStore.getState().clearSession("host-a");
    }
  });
});

describe("AgentStreamView history row renders", () => {
  const HOST = "host-accounts";
  const OWNER = { id: "owner", label: "Robin", avatarRevision: null, service: false };
  const SECOND = { id: "second", label: "Alex", avatarRevision: null, service: false };
  let publishAccounts: ((accounts: AccessAccountsSnapshot["accounts"]) => void) | null = null;
  let hostRuntime: HostRuntimeStore;

  // A host with accounts, whose account list arrives when the test says so.
  beforeEach(async () => {
    const observeAccessAccounts: DaemonClient["observeAccessAccounts"] = (listener) => {
      const subscriptionId = "accounts";
      type Ready = Awaited<ReturnType<DaemonClient["observeAccessAccounts"]>["ready"]>;
      let resolveReady: (first: Ready) => void = () => {};
      const ready = new Promise<Ready>((resolve) => {
        resolveReady = resolve;
      });
      publishAccounts = (accounts) => {
        listener?.({ accounts });
        resolveReady({ requestId: "accounts-request", subscriptionId, accounts });
      };
      return {
        subscriptionId,
        ready,
        subscribe: () => () => {},
        ...releasable(() => {
          publishAccounts = null;
        }),
      };
    };
    hostRuntime = await connectHostRuntime({
      serverId: HOST,
      client: createConnectedHostClient({
        serverId: HOST,
        features: { daemonAccounts: true },
        answers: { observeAccessAccounts },
      }),
    });
    globalThis.__PASEO_RENDER_PROFILE_ENABLED__ = true;
    globalThis.__PASEO_RENDER_PROFILE_REASONS__ = {};
    // Runs after the stream is unmounted.
    return () => {
      globalThis.__PASEO_RENDER_PROFILE_ENABLED__ = false;
      globalThis.__PASEO_RENDER_PROFILE_REASONS__ = {};
      hostRuntime.dispose();
      useSessionStore.getState().clearSession(HOST);
    };
  });

  /** How many times a prompt's row has rendered. */
  function promptRowRenders(): number {
    return globalThis.__PASEO_RENDER_PROFILE_REASONS__?.["StreamRow:user_message"]?.render ?? 0;
  }

  function thread(history: StreamItem[], head: StreamItem[]): AgentStreamViewProps {
    const props = baseProps("agent-rows", history, head, head.length > 0);
    return { ...props, serverId: HOST, context: { ...props.context, serverId: HOST } };
  }

  /** Reads the same directory stream as the chat, to show when the chat has it. */
  function AccountCount() {
    const directory = useAccountDirectory(HOST, true);
    return <div data-testid="account-count">{directory?.snapshot?.accounts.length ?? 0}</div>;
  }

  function show(props: AgentStreamViewProps) {
    const view = (
      <HostRuntimeStoreProvider store={hostRuntime}>
        <AgentStreamView {...props} />
        <AccountCount />
      </HostRuntimeStoreProvider>
    );
    if (container?.isConnected) {
      act(() => root.render(streamTree(view)));
    } else {
      mountStream(view);
    }
  }

  async function receiveAccounts(accounts: AccessAccountsSnapshot["accounts"]) {
    await expect.poll(() => publishAccounts).not.toBeNull();
    act(() => publishAccounts?.(accounts));
    await expect
      .element(page.getByTestId("account-count"))
      .toHaveTextContent(String(accounts.length));
  }

  it("keeps mounted history rows when a solo host's account list arrives", async () => {
    const prompt = userPrompt("u1", "Fix webhook timeout");
    show(thread([prompt, assistantReply("a1", "Done.")], []));
    await expect.poll(() => container.textContent).toContain("Done.");
    const rendersOnMount = promptRowRenders();
    expect(rendersOnMount).toBeGreaterThan(0);

    await receiveAccounts([OWNER]);

    expect(promptRowRenders()).toBe(rendersOnMount);
  });

  it("keeps mounted history rows while the live turn grows", async () => {
    // The only prompt is in history, so every prompt row render counted here is a history row.
    const history = [userPrompt("u1", "Fix webhook timeout"), assistantReply("a1", "Done.")];
    show(thread(history, [assistantReply("a2", "Looking.")]));
    await expect.poll(() => container.textContent).toContain("Looking.");
    await receiveAccounts([OWNER]);
    const rendersBeforeGrowth = promptRowRenders();
    expect(rendersBeforeGrowth).toBeGreaterThan(0);

    show(thread(history, [assistantReply("a2", "Looking. Found")]));
    show(thread(history, [assistantReply("a2", "Looking. Found it.")]));

    await expect.poll(() => container.textContent).toContain("Found it.");
    expect(promptRowRenders()).toBe(rendersBeforeGrowth);
  });

  it("estimates a collapsed long prompt at the height its row draws", async () => {
    const prompt = userPrompt("u1", "Check the retry limit.\n\n".repeat(60));
    show(thread([prompt, assistantReply("a1", "Done.")], []));
    await expect.poll(() => container.textContent).toContain("Done.");
    const rowTop = (testId: string) =>
      page.getByTestId(testId).element().getBoundingClientRect().top;
    const drawn = rowTop("assistant-message") - rowTop("user-message");

    const estimate = estimateInitialStreamItemHeight(prompt, STREAM_FRAME_STYLE.width) ?? 0;

    expect(Math.abs(estimate - drawn)).toBeLessThanOrEqual(8);
  });

  it("redraws history rows with authors once the account list shows a shared host", async () => {
    const prompt: UserMessageItem = {
      ...userPrompt("u1", "Fix webhook timeout"),
      author: { accountId: "second", label: "Alex" },
    };
    show(thread([prompt, assistantReply("a1", "Done.")], []));
    await expect.poll(() => container.textContent).toContain("Done.");
    expect(container.textContent).not.toContain("Alex");

    await receiveAccounts([OWNER, SECOND]);

    await expect.poll(() => container.textContent).toContain("Alex");
  });
});
