import React, { act, useCallback, useState, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, Text, View } from "react-native";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { router } from "expo-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { z } from "zod";
import {
  useAgent,
  type PluginChatFooterItemProps,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { AgentStreamView } from "@/agent-stream/view";
import type { ToastApi } from "@/components/toast-host";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { connectedPluginHosts } from "../client-state/connected-hosts";
import { agent as agentFixture, workspace as workspaceFixture } from "../client-state/fixtures";
import { Markdown } from "../react-native/markdown";
import { pluginRegistry } from "../registry";
import type { InstalledPlugin } from "../types";
import { PluginChatFooterItems, useInsidePluginChatFooter } from "./index";
import { emptyPluginContributions } from "../empty-contributions";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => vi.stubGlobal("React", React));

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function mount(node: ReactNode, toast: ToastApi): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <CoreRegistriesProvider>
            <ToastApiProvider api={toast}>
              {node}
              <FloatingPanelPortalHost />
            </ToastApiProvider>
          </CoreRegistriesProvider>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

function makePlugin(
  id: string,
  serverId: string,
  chatFooterItems: InstalledPlugin["chatFooterItems"],
  overrides: Partial<InstalledPlugin> = {},
): InstalledPlugin {
  return {
    ...emptyPluginContributions(),
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    id,
    serverId,
    clientBundle: "bundle",
    queryClient: new QueryClient(),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: `chat-footer-items-test-${id}`,
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => undefined,
    surfaces: [{ id: "details", title: "Details", Component: () => null }],
    chatFooterItems,
    ...overrides,
  };
}

function setInstalledPlugins(plugins: InstalledPlugin[]) {
  vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue(plugins);
  vi.spyOn(pluginRegistry, "subscribe").mockImplementation(() => () => {});
}

function makeToast(): ToastApi {
  return {
    show: vi.fn(),
    error: vi.fn(),
  } as unknown as ToastApi;
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  useSessionStore.setState({ sessions: {} });
  vi.restoreAllMocks();
});

const hostWidth600Style = { width: 600 };
const streamFrame600Style = { width: 600, height: 300 };
const nestedStreamFrame400Style = { width: 400, height: 150 };

describe("PluginChatFooterItems", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("mounts items from multiple plugins on the matching host, passes identity + openScreen, and keeps a raw bounded canvas", () => {
    vi.spyOn(connectedPluginHosts, "getSnapshot").mockReturnValue(["host-a"]);
    useSessionStore.getState().initializeSession("host-a", null);
    seedSessionWorkspaces("host-a", new Map([[workspaceFixture.id, workspaceFixture]]));
    useSessionStore
      .getState()
      .setAgents(
        "host-a",
        new Map([
          ["agent-1", { ...agentFixture, serverId: "host-a", id: "agent-1", title: "Review PR" }],
        ]),
      );
    const pushSpy = vi.spyOn(router, "push").mockImplementation(() => undefined);

    const pluginOne = makePlugin("plugin-one", "host-a", [
      {
        id: "first",
        Component: function FirstFooter({ agentId, host, openScreen }: PluginChatFooterItemProps) {
          const title = useAgent(agentId, (agent) => agent.title);
          const inside = useInsidePluginChatFooter();
          const handlePress = useCallback(
            () => openScreen({ screenId: "details", params: { agentId } }),
            [agentId, openScreen],
          );
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Open ${title} on ${host.id}`}
              onPress={handlePress}
            >
              <Text>{`one:${agentId}:${title}:inside=${inside}`}</Text>
            </Pressable>
          );
        },
      },
    ]);
    const pluginTwo = makePlugin("plugin-two", "host-a", [
      {
        id: "null-item",
        Component() {
          return null;
        },
      },
      {
        id: "second",
        Component({ agentId }: PluginChatFooterItemProps) {
          return (
            <View testID="second-footer-card">
              <Text>{`two:${agentId}`}</Text>
            </View>
          );
        },
      },
    ]);
    const foreignPlugin = makePlugin("plugin-other", "host-b", [
      {
        id: "foreign",
        Component() {
          return <Text>foreign-host-item</Text>;
        },
      },
    ]);
    setInstalledPlugins([pluginOne, pluginTwo, foreignPlugin]);

    const container = mount(
      <View style={hostWidth600Style}>
        <PluginChatFooterItems serverId="host-a" agentId="agent-1" />
      </View>,
      makeToast(),
    );

    expect(container.textContent).toContain("one:agent-1:Review PR:inside=true");
    expect(container.textContent).toContain("two:agent-1");
    expect(container.textContent).not.toContain("foreign-host-item");

    const hostBox = container.querySelector(
      '[data-testid="plugin-chat-footer-items"]',
    ) as HTMLElement;
    const hostStyle = getComputedStyle(hostBox);
    expect(hostStyle.paddingLeft).toBe("0px");
    expect(hostStyle.paddingRight).toBe("0px");
    expect(hostStyle.borderLeftWidth).toBe("0px");
    expect(hostStyle.borderRightWidth).toBe("0px");

    const childBox = container.querySelector('[data-testid="second-footer-card"]') as HTMLElement;
    expect(childBox.getBoundingClientRect().width).toBe(hostBox.getBoundingClientRect().width);

    const button = container.querySelector('[role="button"]') as HTMLElement;
    act(() => {
      button.click();
    });
    expect(pushSpy).toHaveBeenCalledWith(
      "/h/host-a/plugin/plugin-one/surface/details?param.agentId=agent-1",
    );
  });

  it("passes navigation to footer items", () => {
    const navigateSpy = vi.spyOn(router, "navigate").mockImplementation(() => undefined);
    setInstalledPlugins([
      makePlugin("navigating", "host-a", [
        {
          id: "open",
          Component: function OpenFooter({ navigation }: PluginChatFooterItemProps) {
            const handlePress = useCallback(
              () => navigation?.openAgent({ agentId: "agent-2" }),
              [navigation],
            );
            return (
              <Pressable accessibilityRole="button" onPress={handlePress}>
                <Text>Open agent</Text>
              </Pressable>
            );
          },
        },
      ]),
    ]);

    const container = mount(
      <PluginChatFooterItems serverId="host-a" agentId="agent-1" />,
      makeToast(),
    );
    const button = container.querySelector('[role="button"]') as HTMLElement;
    act(() => button.click());

    expect(navigateSpy).toHaveBeenCalledWith(buildHostAgentDetailRoute("host-a", "agent-2"));
  });

  it("isolates a throwing footer item in its own error boundary and resets on agent change", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const brokenPlugin = makePlugin("broken", "host-a", [
      {
        id: "boom",
        Component({ agentId }: PluginChatFooterItemProps) {
          if (agentId === "agent-bad") throw new Error("boom in footer");
          return <Text>{`ok:${agentId}`}</Text>;
        },
      },
    ]);
    const healthyPlugin = makePlugin("healthy", "host-a", [
      {
        id: "healthy",
        Component({ agentId }: PluginChatFooterItemProps) {
          return <Text>{`healthy:${agentId}`}</Text>;
        },
      },
    ]);
    setInstalledPlugins([brokenPlugin, healthyPlugin]);

    function Harness() {
      const [agentId, setAgentId] = useState("agent-bad");
      const switchAgent = useCallback(() => setAgentId("agent-good"), []);
      return (
        <>
          <Pressable accessibilityRole="button" onPress={switchAgent}>
            <Text>Switch agent</Text>
          </Pressable>
          <PluginChatFooterItems serverId="host-a" agentId={agentId} />
        </>
      );
    }

    const container = mount(<Harness />, makeToast());
    expect(container.textContent).toContain("Plugin failed: boom in footer");
    expect(container.textContent).toContain("healthy:agent-bad");

    const switchButton = container.querySelector('[role="button"]') as HTMLElement;
    act(() => {
      switchButton.click();
    });
    expect(container.textContent).toContain("ok:agent-good");
    expect(container.textContent).toContain("healthy:agent-good");
    expect(container.textContent).not.toContain("Plugin failed");
  });

  it("leaves zero height when all registered footer items return null", () => {
    const nullPlugin = makePlugin("null-only", "host-a", [
      {
        id: "empty",
        Component() {
          return null;
        },
      },
    ]);
    setInstalledPlugins([nullPlugin]);

    const container = mount(
      <PluginChatFooterItems serverId="host-a" agentId="agent-1" />,
      makeToast(),
    );
    const hostBox = container.querySelector(
      '[data-testid="plugin-chat-footer-items"]',
    ) as HTMLElement;
    expect(hostBox.getBoundingClientRect().height).toBe(0);
  });

  it("suppresses plugin chat footer items in readOnly AgentStreamView and nested chat footers", () => {
    const plugin = makePlugin("footer-plugin", "host-a", [
      {
        id: "status",
        Component({ agentId }: PluginChatFooterItemProps) {
          return <Text>{`stream-footer:${agentId}`}</Text>;
        },
      },
    ]);
    setInstalledPlugins([plugin]);

    const streamProps = {
      agentId: "agent-1",
      serverId: "host-a",
      context: {
        serverId: "host-a",
        id: "agent-1",
        status: "idle" as const,
        cwd: "/repo/paseo",
      },
      streamItems: [],
      pendingPermissions: new Map(),
      turnPresentation: { isActive: false, isCancelling: false, startedAt: null, turnId: null },
      isAuthoritativeHistoryReady: true,
    };

    const focus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
    const interactiveContainer = mount(
      <PaneFocusProvider value={focus}>
        <View style={streamFrame600Style}>
          <AgentStreamView {...streamProps} />
        </View>
      </PaneFocusProvider>,
      makeToast(),
    );
    expect(interactiveContainer.textContent).toContain("stream-footer:agent-1");

    const readOnlyContainer = mount(
      <PaneFocusProvider value={focus}>
        <View style={streamFrame600Style}>
          <AgentStreamView {...streamProps} readOnly />
        </View>
      </PaneFocusProvider>,
      makeToast(),
    );
    expect(readOnlyContainer.textContent).not.toContain("stream-footer:agent-1");
    expect(readOnlyContainer.querySelector('[data-testid="plugin-chat-footer-items"]')).toBeNull();

    const nestedPlugin = makePlugin("nested-footer-plugin", "host-a", [
      {
        id: "nested",
        Component({ agentId }: PluginChatFooterItemProps) {
          return (
            <View testID="nested-host">
              <Text>{`outer:${agentId}`}</Text>
              <View style={nestedStreamFrame400Style}>
                <AgentStreamView {...streamProps} agentId="nested-agent" />
              </View>
            </View>
          );
        },
      },
    ]);
    setInstalledPlugins([nestedPlugin]);
    const nestedContainer = mount(
      <PaneFocusProvider value={focus}>
        <View style={streamFrame600Style}>
          <AgentStreamView {...streamProps} />
        </View>
      </PaneFocusProvider>,
      makeToast(),
    );
    expect(nestedContainer.textContent).toContain("outer:agent-1");
    expect(nestedContainer.textContent).not.toContain("outer:nested-agent");
    expect(
      nestedContainer.querySelectorAll('[data-testid="plugin-chat-footer-items"]'),
    ).toHaveLength(1);
  });
});

describe("AgentStreamView plugin timeline rows and chat footers", () => {
  const streamProps = {
    agentId: "agent-1",
    serverId: "host-a",
    context: {
      serverId: "host-a",
      id: "agent-1",
      status: "idle" as const,
      cwd: "/repo/paseo",
    },
    streamItems: [
      {
        kind: "plugin" as const,
        id: "row-1",
        pluginId: "workspace-probe",
        pluginItemId: "row-1",
        itemKind: "report",
        version: 1,
        data: {},
        timestamp: new Date("2026-01-01T00:00:00.000Z"),
      },
    ],
    pendingPermissions: new Map(),
    turnPresentation: { isActive: false, isCancelling: false, startedAt: null, turnId: null },
    isAuthoritativeHistoryReady: true,
  };

  const workspaceProbe = () =>
    makePlugin(
      "workspace-probe",
      "host-a",
      [
        {
          id: "status",
          Component({ workspaceId }: PluginChatFooterItemProps) {
            return <Text>{`footer-workspace:${workspaceId}`}</Text>;
          },
        },
      ],
      {
        timelineRenderers: [
          {
            kind: "report",
            version: 1,
            schema: z.object({}),
            Component({ workspaceId }: PluginTimelineItemProps) {
              return <Text>{`row-workspace:${workspaceId}`}</Text>;
            },
          },
        ],
      },
    );

  function mountStream(props: ComponentProps<typeof AgentStreamView>) {
    const focus = createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true });
    return mount(
      <PaneFocusProvider value={focus}>
        <View style={streamFrame600Style}>
          <AgentStreamView {...props} />
        </View>
      </PaneFocusProvider>,
      makeToast(),
    );
  }

  it.each([
    {
      source: "the workspace",
      workspace: { serverId: "host-a", workspaceId: "wks-shell", key: "host-a:wks-shell" },
      agentWorkspaceId: undefined,
      expected: "wks-shell",
    },
    {
      source: "the agent record when no workspace is mounted",
      workspace: undefined,
      agentWorkspaceId: "wks-agent",
      expected: "wks-agent",
    },
    {
      source: "neither for an unlinked agent",
      workspace: undefined,
      agentWorkspaceId: undefined,
      expected: "undefined",
    },
  ])("takes workspaceId from $source", async ({ workspace, agentWorkspaceId, expected }) => {
    setInstalledPlugins([workspaceProbe()]);

    const container = mountStream({
      ...streamProps,
      workspace,
      context: { ...streamProps.context, workspaceId: agentWorkspaceId },
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain(`row-workspace:${expected}`);
      expect(container.textContent).toContain(`footer-workspace:${expected}`);
    });
  });

  it("opens a workspace file linked from Markdown in a plugin timeline row", async () => {
    const onOpenWorkspaceFile = vi.fn();
    setInstalledPlugins([
      makePlugin("workspace-probe", "host-a", [], {
        timelineRenderers: [
          {
            kind: "report",
            version: 1,
            schema: z.object({}),
            Component() {
              return <Markdown>{"[the report](docs/report.md)"}</Markdown>;
            },
          },
        ],
      }),
    ]);

    mountStream({ ...streamProps, onOpenWorkspaceFile });
    await page.getByText("the report", { exact: true }).click();

    await vi.waitFor(() =>
      expect(onOpenWorkspaceFile).toHaveBeenCalledWith({
        location: expect.objectContaining({ path: "docs/report.md" }),
        disposition: expect.any(String),
      }),
    );
  });
});
