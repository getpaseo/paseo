/**
 * @vitest-environment jsdom
 */
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import {
  TabStrip,
  type TabPresentationResolver,
  type TabStripItem,
} from "@/screens/workspace/tabs/tab-strip";
import { WorkspaceTabs, type WorkspaceTabsProps } from "@/screens/workspace/tabs/workspace-tabs";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";
import { buildDeterministicWorkspaceTabId } from "@/workspace-tabs/identity";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOOP = () => {};
const NO_MENU = () => null;
const SERVER_ID = "srv-tabs-commit1";
const WORKSPACE = workspaceRef(SERVER_ID, "ws-commit1");

const SHELL_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: true,
  leadingPreferredWidth: 320,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: true,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
  consumesWideTopInset: true,
};

const TEST_LAUNCHER: NewTabLauncher = {
  showChanges: false,
  showPullRequest: false,
  showBrowser: false,
  terminalDisabled: true,
  launch: NOOP,
};

function EmptyIcon() {
  return null;
}

function makeAgent(id: string, title: string): Agent {
  const now = new Date();
  return {
    serverId: SERVER_ID,
    id,
    provider: "claude",
    status: "idle",
    cwd: "/repo/paseo",
    workspaceId: WORKSPACE.workspaceId,
    title,
    model: null,
    turn: TURN_LIVENESS_IDLE,
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    lastActivityAt: now,
    persistence: null,
    parentAgentId: null,
    labels: {},
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: "default",
    availableModes: [],
    pendingPermissions: [],
  };
}

function seedAgentSession(agents: Agent[]) {
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, null, 1);
  store.setAgents(SERVER_ID, new Map(agents.map((agent) => [agent.id, agent])));
}

interface Commit1Capture {
  html: string;
}

function createCommit1Capture(): Commit1Capture {
  return { html: "" };
}

/**
 * Captures the DOM produced by Commit 1 strictly after DOM mutation and strictly before any
 * `useLayoutEffect` inside following sibling components (`WorkspaceTabs` / `TabStrip`), and
 * before any `onLayout` fires.
 */
function Commit1Probe({
  capture,
  target,
}: {
  capture: Commit1Capture;
  target: HTMLElement | null;
}) {
  useLayoutEffect(() => {
    if (!capture.html && target) {
      capture.html = target.innerHTML;
    }
  }, [capture, target]);
  return null;
}

function makeStripItem(id: string, isActive: boolean): TabStripItem {
  return {
    tab: { key: id, tabId: id, kind: "new_tab", target: { kind: "new_tab" } },
    isActive,
    isClosing: false,
  };
}

function makeLabelResolver(labels: Record<string, string>): TabPresentationResolver {
  return (tab, render) => {
    const label = labels[tab.tabId] ?? tab.tabId;
    return render(
      {
        key: tab.key,
        kind: tab.kind,
        label,
        subtitle: "",
        tooltip: label,
        modified: false,
        showCloseButton: true,
        titleState: "ready",
        icon: EmptyIcon,
        statusBucket: null,
      },
      label,
    );
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let activeModel: ReturnType<typeof createTestWorkspaceScreenModel> | null = null;

beforeEach(() => {
  ensurePanelsRegistered();
  seedAgentSession([
    makeAgent("agent-perf", "Performance Lead"),
    makeAgent("agent-sec", "Security Lead"),
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  activeModel?.dispose();
  activeModel = null;
  container?.remove();
  root = null;
  container = null;
  useSessionStore.getState().clearSession(SERVER_ID);
});

function StripTestProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: React.ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <CoreActionsProvider>
          <ToastProvider>
            <PortalProvider>{children}</PortalProvider>
          </ToastProvider>
        </CoreActionsProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}

function WorkspaceTabsTestProviders({
  model,
  children,
}: {
  model: ReturnType<typeof createTestWorkspaceScreenModel>;
  children: React.ReactNode;
}) {
  return (
    <ViewportProvider>
      <ShellLayoutProvider intent={SHELL_INTENT} reconcileOverlayStore={false}>
        <NewTabLauncherProvider value={TEST_LAUNCHER}>
          <WorkspaceProvider workspace={WORKSPACE}>
            <WorkspaceScreenModelProvider model={model}>{children}</WorkspaceScreenModelProvider>
          </WorkspaceProvider>
        </NewTabLauncherProvider>
      </ShellLayoutProvider>
    </ViewportProvider>
  );
}

describe("Workspace tab bar Commit 1 rendering (zero blank frames)", () => {
  it("renders all known WorkspaceTabs chips with real titles on Commit 1 before any layout effect or onLayout", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const model = createTestWorkspaceScreenModel(WORKSPACE);
    activeModel = model;
    const tabs: WorkspaceTabsProps["tabs"] = [
      {
        key: "agent_agent-perf",
        tabId: "agent_agent-perf",
        kind: "agent",
        target: { kind: "agent", agentId: "agent-perf" },
      },
      {
        key: "file_notes.md",
        tabId: "file_notes.md",
        kind: "file",
        target: { kind: "file", path: "notes.md" },
      },
      {
        key: "new-tab-1",
        tabId: "new-tab-1",
        kind: "new_tab",
        target: { kind: "new_tab" },
      },
    ];

    const commit1 = createCommit1Capture();

    await act(async () => {
      root?.render(
        <StripTestProviders queryClient={queryClient}>
          <WorkspaceTabsTestProviders model={model}>
            <Commit1Probe capture={commit1} target={container} />
            <WorkspaceTabs
              paneId="pane-main"
              isFocused
              tabs={tabs}
              activeTabId="agent_agent-perf"
              focusModeEnabled={false}
              availableWidth={800}
            />
          </WorkspaceTabsTestProviders>
        </StripTestProviders>,
      );
    });

    expect(commit1.html.length).toBeGreaterThan(0);
    const doc = new DOMParser().parseFromString(commit1.html, "text/html");
    const chips = doc.querySelectorAll('[data-testid^="workspace-tab-"]');
    expect(chips.length).toBe(3);

    const perfChip = doc.querySelector('[data-testid="workspace-tab-agent_agent-perf"]');
    const fileChip = doc.querySelector(
      `[data-testid="workspace-tab-${buildDeterministicWorkspaceTabId({ kind: "file", path: "notes.md" })}"]`,
    );
    const newTabChip = doc.querySelector('[data-testid="workspace-tab-new-tab-1"]');

    expect(perfChip?.textContent).toContain("Performance Lead");
    expect(fileChip?.textContent).toContain("notes.md");
    expect(newTabChip?.textContent).toContain("New tab");
  });

  it("renders all TabStrip chips on Commit 1 in both fitting and overflowing widths without onLayout measurements", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const items = [makeStripItem("a", true), makeStripItem("b", false), makeStripItem("c", false)];
    const resolvePresentation = makeLabelResolver({ a: "Alpha", b: "Beta", c: "Gamma" });

    const fitCommit1 = createCommit1Capture();

    await act(async () => {
      root?.render(
        <StripTestProviders queryClient={queryClient}>
          <Commit1Probe capture={fitCommit1} target={container} />
          <TabStrip
            tabs={items}
            resolvePresentation={resolvePresentation}
            availableWidth={600}
            onSelect={NOOP}
            onClose={NOOP}
            onReorder={NOOP}
            renderMenu={NO_MENU}
            renderNewTabMenu={NO_MENU}
            focusModeEnabled={false}
            onExitFocusMode={NOOP}
          />
        </StripTestProviders>,
      );
    });

    const fitDoc = new DOMParser().parseFromString(fitCommit1.html, "text/html");
    expect(fitDoc.querySelectorAll('[data-testid^="workspace-tab-"]').length).toBe(3);
    expect(fitDoc.querySelector('[data-testid="workspace-tab-a"]')?.textContent).toContain("Alpha");
    expect(fitDoc.querySelector('[data-testid="workspace-tab-b"]')?.textContent).toContain("Beta");
    expect(fitDoc.querySelector('[data-testid="workspace-tab-c"]')?.textContent).toContain("Gamma");
    expect(fitDoc.querySelector('[data-testid="workspace-tabs-scroll-shade-left"]')).toBeNull();

    // Narrow pane width where 3 tabs cannot fit at 64px minimum -> horizontal scroll mode on Commit 1.
    const overflowCommit1 = createCommit1Capture();

    await act(async () => {
      root?.render(null);
    });
    await act(async () => {
      root?.render(
        <StripTestProviders queryClient={queryClient}>
          <Commit1Probe capture={overflowCommit1} target={container} />
          <TabStrip
            tabs={items}
            resolvePresentation={resolvePresentation}
            availableWidth={180}
            onSelect={NOOP}
            onClose={NOOP}
            onReorder={NOOP}
            renderMenu={NO_MENU}
            renderNewTabMenu={NO_MENU}
            focusModeEnabled={false}
            onExitFocusMode={NOOP}
          />
        </StripTestProviders>,
      );
    });

    const overflowDoc = new DOMParser().parseFromString(overflowCommit1.html, "text/html");
    expect(overflowDoc.querySelectorAll('[data-testid^="workspace-tab-"]').length).toBe(3);
    expect(
      overflowDoc.querySelector('[data-testid="workspace-tabs-scroll-shade-left"]'),
    ).not.toBeNull();
    expect(overflowDoc.querySelector('[data-testid="workspace-new-tab-button"]')).not.toBeNull();
  });
});
