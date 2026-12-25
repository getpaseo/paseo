import React, { act, useContext, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { preloadMarkdownParser } from "react-native-enriched-markdown";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { paintTestColors } from "../../../test-stubs/react-native-unistyles";
import type { PluginMarkdownMatcherPressContext } from "@getpaseo/plugin/client";
import { AgentStreamView } from "@/agent-stream/view";
import * as adaptiveModalSheet from "@/components/adaptive-modal-sheet";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links";
import { HostMarkdownMatchersContext } from "@/components/markdown/host-matchers";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import { definePanel, registerPanel } from "@/panels/panel-registry";
import { SheetPane, SheetPaneHostProvider } from "@/screens/workspace/sheet-pane";
import { WorkspacePaneContent } from "@/screens/workspace/workspace-pane-content";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useSessionStore } from "@/stores/session-store";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import type { SheetTab } from "@/stores/workspace-layout-store";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { catalogFixture } from "../catalog-fixture";
import { agent, workspace } from "../client-state/fixtures";
import { pluginExecutionApprovals } from "../execution-approval";
import { PluginInstallationProvider } from "../installation-provider";
import { PluginMarkdownSurface } from "../markdown-surface";
import { PluginNavigateProvider, type PluginNavigationRoute } from "../navigation";
import { PluginPopoverContent } from "../popover";
import { Markdown } from "../react-native/markdown";
import { Modal } from "../react-native/modal";
import { pluginRegistry } from "../registry";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOSTS = ["host-a", "host-b"];
// The incident matcher comes first because the ticket pattern matches its IDs too.
const BUNDLE = `(function() {
  return { default: function(plugin) {
    const record = (context) => { globalThis.__presses.push(context); };
    plugin.addMarkdownMatcher({ id: "incident", pattern: /\\bINC-\\d{3,8}\\b/,
      style: { color: "statusWarning", backgroundColor: "surface2" }, onPress: record });
    plugin.addMarkdownMatcher({ id: "throws", pattern: /\\bBOOM-\\d+\\b/,
      onPress() { throw new Error("Tracker unreachable"); } });
    plugin.addMarkdownMatcher({ id: "rejects", pattern: /\\bLATE-\\d+\\b/,
      async onPress() { throw new Error("Tracker timed out"); } });
    plugin.addMarkdownMatcher({ id: "note", pattern: /\\bNOTE-\\d+\\b/, style: {}, onPress: record });
    plugin.addMarkdownMatcher({ id: "ticket", pattern: /\\b[A-Z]{2,5}-\\d+\\b/, onPress: record });
    plugin.addScreen({ id: "incident", title: "Incident", Component() { return null; } });
    plugin.addSettingsScreen({ id: "tracker", title: "Tracker", icon: "Settings", Component() { return null; } });
    return function() {};
  } };
})`;
const WARNING = "rgb(217, 119, 6)";
const RAISED = "rgb(244, 244, 245)";

const TOAST = {
  show: () => () => {},
  copied: () => {},
  error: (message: string) => toastErrors.push(message),
};

let root: Root;
let container: HTMLDivElement;
let presses: PluginMarkdownMatcherPressContext[];
let toastErrors: string[];

/**
 * Moves the mouse off the text. The page keeps it where an earlier test file left it, and Chromium
 * hovers whatever renders underneath, which would underline a link whose look is being compared.
 */
async function parkPointer(): Promise<void> {
  const spot = document.createElement("div");
  // Left edge, below the few lines these tests draw.
  spot.style.cssText = "position:fixed;left:0;top:300px;width:10px;height:10px";
  document.body.append(spot);
  await userEvent.hover(spot);
  spot.remove();
}

beforeEach(async () => {
  await parkPointer();
  vi.stubGlobal("React", React);
  presses = [];
  toastErrors = [];
  steps = [];
  vi.stubGlobal("__presses", presses);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await i18n.changeLanguage("en");
  await preloadMarkdownParser();
  useSessionStore.getState().initializeSession("host-a", null);
  useSessionStore.getState().setWorkspaces("host-a", new Map([[workspace.id, workspace]]));
  useSessionStore
    .getState()
    .setAgents("host-a", new Map([[agent.id, { ...agent, serverId: "host-a" }]]));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  act(() => {
    for (const serverId of HOSTS) pluginRegistry.removeHost(serverId);
  });
  useSessionStore.setState({ sessions: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Publishes the host's catalog through the app's registry, evaluating each plugin's bundle. */
function install(serverId: string, ids: string[] = ["tracker"]): void {
  act(() => {
    for (const id of ids) pluginExecutionApprovals.setDecision(serverId, id, "approved");
    pluginRegistry.installCatalog(
      serverId,
      ids.map((id) =>
        catalogFixture({ id, requirements: { paseo: ">=0.8.0" }, clientBundle: BUNDLE }),
      ),
      { audio: { play: async () => 0 } },
    );
  });
}

function render(node: ReactNode): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <I18nextProvider i18n={i18n}>
          <ToastApiProvider api={TOAST}>{node}</ToastApiProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    ),
  );
}

function renderOnHost(text: string, options: { streaming?: boolean } = {}): void {
  render(
    <PluginMarkdownSurface serverId="host-a">
      <MarkdownRenderer text={text} serverId="host-a" streaming={options.streaming} />
    </PluginMarkdownSurface>,
  );
}

function findLink(label: string): HTMLAnchorElement | undefined {
  return Array.from(container.querySelectorAll("a")).find((anchor) => anchor.textContent === label);
}

function link(label: string): HTMLAnchorElement {
  const found = findLink(label);
  if (!found) throw new Error(`Expected a link reading ${label}`);
  return found;
}

async function press(label: string): Promise<void> {
  await act(async () => link(label).click());
}

function look(label: string) {
  const style = getComputedStyle(link(label));
  return {
    color: style.color,
    background: style.backgroundColor,
    underline: style.textDecorationLine,
  };
}

function places() {
  return presses.map((context) => ({
    text: context.match.text,
    context: context.context,
    workspaceId: context.context === "global" ? undefined : context.workspace.id,
    agentId: context.context === "agent" ? context.agent.id : undefined,
  }));
}

const DRAFT_TAB: WorkspaceTabDescriptor = {
  key: "tab-a",
  tabId: "tab-a",
  kind: "draft",
  target: { kind: "draft", draftId: "draft-a" },
};

// The workspace screen registers the real panels; this stands in for the one the pane test opens.
registerPanel(
  definePanel("draft", {
    component: () => <MarkdownRenderer text="Panel ENG-3" serverId="host-a" />,
    useDescriptor: () => ({
      label: "Panel",
      subtitle: "",
      tooltip: "",
      titleState: "ready",
      icon: () => null,
      statusBucket: null,
    }),
  }),
);
const SHEET_TAB: SheetTab = {
  tab: { tabId: "tab-a", target: DRAFT_TAB.target, createdAt: 0 },
  policy: { openAsTab: false },
  parentTabId: null,
};
const SHEET_WORKSPACE = workspaceRef("host-a", workspace.id);
const SHEET_PANE_HOST = { isWorkspaceFocused: true };
/** What happened, in order: the sheet or overlay closing, and the routes navigated to. */
let steps: unknown[] = [];
const navigate = (route: PluginNavigationRoute) => steps.push(route);
const closeSheet = () => steps.push("close sheet");
const closePopover = () => steps.push("close popover");
const onModalOpenChange = (open: boolean) => steps.push(open ? "open modal" : "close modal");

const OTHER_WORKSPACE = { ...workspace, id: "workspace-other", name: "other" };
const REMOTE_WORKSPACE = {
  kind: "workspace",
  key: `host-b:${OTHER_WORKSPACE.id}`,
  hostId: "host-b",
  id: OTHER_WORKSPACE.id,
} as const;

/** A modal draws in a portal, outside the test's container. */
function portalLink(label: string): HTMLAnchorElement {
  const found = Array.from(document.querySelectorAll("a")).find(
    (anchor) => anchor.textContent === label,
  );
  if (!found) throw new Error(`Expected an overlay's link reading ${label}`);
  return found;
}

const AGENT_CONTEXT = {
  serverId: "host-a",
  id: agent.id,
  status: "idle" as const,
  cwd: "/repo",
  workspaceId: workspace.id,
};
const STREAM_ITEMS: StreamItem[] = [
  {
    kind: "assistant_message",
    id: "message-1",
    text: "Message ENG-1",
    timestamp: new Date("2026-12-01T00:00:00.000Z"),
  },
];
const PLAN_PERMISSIONS = new Map<string, PendingPermission>([
  [
    "plan-1",
    {
      key: "plan-1",
      agentId: agent.id,
      request: {
        id: "plan-1",
        provider: "claude",
        name: "ExitPlanMode",
        kind: "plan",
        input: { plan: "Plan ENG-2" },
      },
    },
  ],
]);
const IDLE_TURN = { isActive: false, isCancelling: false, startedAt: null, turnId: null };
const STREAM_FRAME_STYLE = { width: 600, height: 600 };

describe("plugin Markdown matcher press context", () => {
  beforeEach(() => install("host-a"));

  it("is the agent for an agent's messages and plan", async () => {
    render(
      <PortalProvider>
        <CoreRegistriesProvider>
          <PaneFocusProvider
            value={createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true })}
          >
            {/* The workspace shell names the host for Markdown that doesn't, like a plan. */}
            <AssistantFileLinkResolverProvider serverId="host-a">
              <View style={STREAM_FRAME_STYLE}>
                <AgentStreamView
                  agentId={agent.id}
                  serverId="host-a"
                  context={AGENT_CONTEXT}
                  streamItems={STREAM_ITEMS}
                  pendingPermissions={PLAN_PERMISSIONS}
                  turnPresentation={IDLE_TURN}
                  isAuthoritativeHistoryReady
                />
              </View>
            </AssistantFileLinkResolverProvider>
          </PaneFocusProvider>
          <FloatingPanelPortalHost />
        </CoreRegistriesProvider>
      </PortalProvider>,
    );

    await press("ENG-1");
    await press("ENG-2");

    const inAgent = { context: "agent", workspaceId: workspace.id, agentId: agent.id };
    expect(places()).toEqual([
      { text: "ENG-1", ...inAgent },
      { text: "ENG-2", ...inAgent },
    ]);
  });

  it("is the workspace for a workspace pane", async () => {
    render(
      <WorkspaceScreenModelProvider
        model={createTestWorkspaceScreenModel(workspaceRef("host-a", workspace.id))}
      >
        <WorkspacePaneContent
          tab={DRAFT_TAB}
          panelRevision={0}
          paneId="pane-a"
          host="main"
          isPaneFocused
          isWorkspaceFocused
        />
      </WorkspaceScreenModelProvider>,
    );

    await press("ENG-3");

    expect(places()).toEqual([
      { text: "ENG-3", context: "workspace", workspaceId: workspace.id, agentId: undefined },
    ]);
  });

  it("closes the sheet it was pressed in before it opens a screen over it", async () => {
    render(
      <PortalProvider>
        <PluginNavigateProvider navigate={navigate}>
          <WorkspaceProvider workspace={SHEET_WORKSPACE}>
            <WorkspaceScreenModelProvider model={createTestWorkspaceScreenModel(SHEET_WORKSPACE)}>
              <SheetPaneHostProvider value={SHEET_PANE_HOST}>
                <SheetPane sheet={SHEET_TAB} panelRevision={0} onClose={closeSheet} isTop />
              </SheetPaneHostProvider>
            </WorkspaceScreenModelProvider>
          </WorkspaceProvider>
        </PluginNavigateProvider>
      </PortalProvider>,
    );

    await press("ENG-3");
    const [context] = presses;
    // Running the press leaves the sheet alone; only going somewhere else closes it.
    expect(steps).toEqual([]);

    expect(() => context.openScreen({ screenId: "missing" })).toThrow("missing");
    expect(steps).toEqual([]);

    act(() => context.openScreen({ screenId: "incident" }));
    act(() => context.openSettings("tracker"));

    expect(steps).toEqual([
      "close sheet",
      "/h/host-a/plugin/tracker/surface/incident",
      "close sheet",
      expect.objectContaining({
        params: { serverId: "host-a", pluginId: "tracker", screenId: "tracker" },
      }),
    ]);
  });

  // Header buttons and composer pills draw their popover inside the surface.
  it("closes the popover it was pressed in before it opens a screen over it", async () => {
    render(
      <CoreRegistriesProvider>
        <PluginNavigateProvider navigate={navigate}>
          <PluginMarkdownSurface serverId="host-a">
            <PluginPopoverContent leave={closePopover}>
              <MarkdownRenderer text="Popover ENG-5" serverId="host-a" />
            </PluginPopoverContent>
          </PluginMarkdownSurface>
        </PluginNavigateProvider>
      </CoreRegistriesProvider>,
    );

    await press("ENG-5");
    expect(steps).toEqual([]);
    act(() => presses[0].openScreen({ screenId: "incident" }));

    expect(steps).toEqual(["close popover", "/h/host-a/plugin/tracker/surface/incident"]);
  });

  it("closes the modal it was pressed in before it opens a screen over it", async () => {
    // Modal.Content loads its sheet with a Metro `require`, which Vite does not provide.
    vi.stubGlobal("require", () => adaptiveModalSheet);
    const tracker = pluginRegistry.getSnapshot()[0];
    render(
      <CoreRegistriesProvider>
        <PluginNavigateProvider navigate={navigate}>
          <PluginMarkdownSurface serverId="host-a">
            <PluginInstallationProvider plugin={tracker}>
              <Modal title="Summary" open onOpenChange={onModalOpenChange}>
                <Modal.Content>
                  <Markdown>Modal ENG-6</Markdown>
                </Modal.Content>
              </Modal>
            </PluginInstallationProvider>
          </PluginMarkdownSurface>
        </PluginNavigateProvider>
      </CoreRegistriesProvider>,
    );

    const match = await vi.waitFor(() => portalLink("ENG-6"));
    await act(async () => match.click());
    act(() => presses[0].openScreen({ screenId: "incident" }));

    expect(steps).toEqual(["close modal", "/h/host-a/plugin/tracker/surface/incident"]);
  });

  it("is the named workspace for Markdown that names one, with the agent only when it is there", async () => {
    useSessionStore.getState().setWorkspaces(
      "host-a",
      new Map([
        [workspace.id, workspace],
        [OTHER_WORKSPACE.id, OTHER_WORKSPACE],
      ]),
    );
    const tracker = pluginRegistry.getSnapshot()[0];
    render(
      <PluginMarkdownSurface serverId="host-a" workspaceId={workspace.id} agentId={agent.id}>
        <PluginInstallationProvider plugin={tracker}>
          <Markdown workspace={workspace.id}>Own ENG-7</Markdown>
          <Markdown workspace={OTHER_WORKSPACE.id}>Elsewhere ENG-8</Markdown>
          <Markdown>Around ENG-9</Markdown>
        </PluginInstallationProvider>
      </PluginMarkdownSurface>,
    );

    await press("ENG-7");
    await press("ENG-8");
    await press("ENG-9");

    const inAgent = { context: "agent", workspaceId: workspace.id, agentId: agent.id };
    expect(places()).toEqual([
      { text: "ENG-7", ...inAgent },
      {
        text: "ENG-8",
        context: "workspace",
        workspaceId: OTHER_WORKSPACE.id,
        agentId: undefined,
      },
      { text: "ENG-9", ...inAgent },
    ]);
  });

  it("takes the matchers and context of the named workspace's host", async () => {
    install("host-b", ["elsewhere"]);
    useSessionStore.getState().initializeSession("host-b", null);
    useSessionStore
      .getState()
      .setWorkspaces("host-b", new Map([[OTHER_WORKSPACE.id, OTHER_WORKSPACE]]));
    const tracker = pluginRegistry.getSnapshot().find((plugin) => plugin.serverId === "host-a");
    if (!tracker) throw new Error("Expected the tracker on host-a");
    render(
      <PluginInstallationProvider plugin={tracker}>
        <Markdown workspace={REMOTE_WORKSPACE}>Remote ENG-10</Markdown>
      </PluginInstallationProvider>,
    );

    await press("ENG-10");

    expect(places()).toEqual([
      {
        text: "ENG-10",
        context: "workspace",
        workspaceId: OTHER_WORKSPACE.id,
        agentId: undefined,
      },
    ]);
  });

  it("is global for a plugin's own Markdown outside a workspace", async () => {
    const tracker = pluginRegistry.getSnapshot()[0];
    render(
      <PluginInstallationProvider plugin={tracker}>
        <Markdown>Screen ENG-4</Markdown>
      </PluginInstallationProvider>,
    );

    await press("ENG-4");

    expect(places()).toEqual([
      { text: "ENG-4", context: "global", workspaceId: undefined, agentId: undefined },
    ]);
  });
});

describe("plugin Markdown matchers in a renderer", () => {
  beforeEach(() => install("host-a"));

  it("draws a match as a link, or in its style without the link look", () => {
    renderOnHost("See [docs](https://example.com), ENG-1 and INC-100.");

    expect(look("ENG-1")).toEqual(look("docs"));
    expect(look("INC-100")).toEqual({ color: WARNING, background: RAISED, underline: "none" });
  });

  it("gives a match nothing to navigate to, unlike a web link", () => {
    renderOnHost("ENG-1 and INC-100 at https://example.com/a today.");

    for (const match of ["ENG-1", "INC-100"]) {
      expect(link(match).hasAttribute("href")).toBe(false);
      expect(getComputedStyle(link(match)).cursor).toBe("pointer");
    }
    expect(link("https://example.com/a").getAttribute("href")).toBe("https://example.com/a");
  });

  it("presses a focused match with Enter or Space", async () => {
    renderOnHost("See ENG-1.");
    expect(link("ENG-1").getAttribute("role")).toBe("link");

    link("ENG-1").focus();
    expect(document.activeElement).toBe(link("ENG-1"));
    await act(() => userEvent.keyboard("{Enter}"));
    await act(() => userEvent.keyboard(" "));

    expect(presses.map((context) => context.match.text)).toEqual(["ENG-1", "ENG-1"]);
  });

  it("draws a reset match without a color in the muted prose of a muted surface", () => {
    render(
      <PluginMarkdownSurface serverId="host-a">
        <MarkdownRenderer text="Quiet NOTE-1 text" serverId="host-a" compact muted />
      </PluginMarkdownSurface>,
    );
    const prose = link("NOTE-1").parentElement;

    expect(look("NOTE-1").color).toBe(prose && getComputedStyle(prose).color);
  });

  it("repaints a styled match when the theme changes", () => {
    renderOnHost("See INC-100.");
    const { colors } = UnistylesRuntime.getTheme();
    let restore: () => void = () => {};

    act(() => {
      restore = paintTestColors({ ...colors, statusWarning: "#00ff00" });
    });

    expect(look("INC-100").color).toBe("rgb(0, 255, 0)");
    act(() => restore());
  });

  it("keeps Paseo's own links, in their look, when a pattern matches inside one", async () => {
    vi.spyOn(window, "open").mockImplementation(() => null);
    const url = "https://[::1]/INC-100";
    renderOnHost(`See [docs](https://example.com) and ${url} today.`);

    await press(url);

    expect(look(url)).toEqual(look("docs"));
    expect(presses).toEqual([]);
  });

  it("runs matchers on a surface that opens only https links", async () => {
    render(
      <PluginMarkdownSurface serverId="host-a">
        <MarkdownRenderer
          text="INC-100 at https://example.com/a, not http://example.com/b."
          serverId="host-a"
          destinations="https"
        />
      </PluginMarkdownSurface>,
    );

    await press("INC-100");

    expect(presses.map((context) => context.match.text)).toEqual(["INC-100"]);
    expect(link("https://example.com/a").getAttribute("href")).toBe("https://example.com/a");
    expect(findLink("http://example.com/b")).toBeUndefined();
  });

  it("toasts what a press throws or rejects with", async () => {
    renderOnHost("BOOM-1 and LATE-2.");

    await press("BOOM-1");
    await press("LATE-2");

    expect(toastErrors).toEqual(["Tracker unreachable", "Tracker timed out"]);
  });

  it("draws a match that may still be streaming in as text", async () => {
    renderOnHost("See ENG-4", { streaming: true });
    expect(findLink("ENG-4")).toBeUndefined();
    expect(container.textContent).toContain("See ENG-4");

    renderOnHost("See ENG-412 now", { streaming: true });
    await press("ENG-412");
    expect(presses.map((context) => context.match.text)).toEqual(["ENG-412"]);
  });

  it("removes matches when the plugin goes away", () => {
    renderOnHost("See ENG-1 and INC-100.");
    expect(container.querySelectorAll("a")).toHaveLength(2);

    install("host-a", []);

    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("See ENG-1 and INC-100.");
  });

  it("matches only the Markdown of a host that registered the matcher", () => {
    render(
      <>
        <PluginMarkdownSurface serverId="host-b">
          <MarkdownRenderer text="Other host ENG-1" serverId="host-b" />
        </PluginMarkdownSurface>
        <PluginMarkdownSurface serverId="host-a">
          <MarkdownRenderer text="Another host's text ENG-2" serverId="host-b" />
          <MarkdownRenderer text="No host ENG-3" />
        </PluginMarkdownSurface>
        <MarkdownRenderer text="No surface ENG-4" serverId="host-a" />
      </>,
    );

    expect(container.querySelectorAll("a")).toHaveLength(0);
  });

  it("keeps the host's patterns while another host's plugins change", () => {
    const seen = new Set<readonly unknown[]>();
    function Probe() {
      const patterns = useContext(HostMarkdownMatchersContext)?.matchers.patterns;
      if (patterns) seen.add(patterns);
      return null;
    }
    render(
      <PluginMarkdownSurface serverId="host-a">
        <Probe />
      </PluginMarkdownSurface>,
    );

    install("host-b");
    expect([...seen].map((patterns) => patterns.length)).toEqual([5]);

    install("host-a", ["tracker", "wiki"]);
    expect([...seen].map((patterns) => patterns.length)).toEqual([5, 10]);
  });
});
