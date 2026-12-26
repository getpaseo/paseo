import React, {
  act,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { Pressable, ScrollView, Text, View, type ViewStyle } from "react-native";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import {
  useWorkspace,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginPopoverProps,
} from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { connectedPluginHosts } from "../client-state/connected-hosts";
import { workspace as workspaceFixture } from "../client-state/fixtures";
import { Markdown } from "../react-native/markdown";
import { pluginRegistry } from "../registry";
import { pluginButtonStore } from "../buttons";
import { PluginComposerTrackPills } from "../composer-pill-track";
import type { InstalledPlugin } from "../types";
import { ComposerPill, PluginComposerPillItems } from "./index";
import { emptyPluginContributions } from "../empty-contributions";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const noop = () => {};
const explodeSync = () => {
  throw new Error("Sync boom");
};
const rowStyle: ViewStyle = { flexDirection: "row" };
const popoverContainerStyle: ViewStyle = { gap: 8 };
const anchoredWrapperStyle: ViewStyle = { position: "absolute", top: 700, left: 40 };
const rawPopoverRootStyle: ViewStyle = { flex: 1, minHeight: 0 };
const rawPopoverHeaderStyle: ViewStyle = { height: 44, justifyContent: "center" };
const rawPopoverScrollStyle: ViewStyle = { flex: 1 };
const rawPopoverFooterStyle: ViewStyle = { height: 44, justifyContent: "center" };
const rawPopoverRowStyle: ViewStyle = { height: 40, justifyContent: "center" };

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function mount(node: ReactNode, toast: ToastApi): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <ToastApiProvider api={toast}>{node}</ToastApiProvider>
      </CoreRegistriesProvider>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

function makePlugin(
  composerPillItems: InstalledPlugin["composerPillItems"],
  overrides: Partial<InstalledPlugin> = {},
): InstalledPlugin {
  return {
    ...emptyPluginContributions(),
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    id: "inbox-plugin",
    serverId: "host-a",
    clientBundle: "bundle",
    queryClient: new QueryClient(),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: "composer-pill-items-test",
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => undefined,
    surfaces: [{ id: "details", title: "Details", Component: () => null }],
    composerPillItems,
    ...overrides,
  };
}

function setInstalledPlugins(plugins: InstalledPlugin[]) {
  vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue(plugins);
  vi.spyOn(pluginRegistry, "subscribe").mockImplementation(() => () => {});
}

function makeToast(): { toast: ToastApi; errors: string[] } {
  const errors: string[] = [];
  const toast = {
    show: vi.fn(),
    error: vi.fn((message: string) => {
      errors.push(message);
    }),
  } as unknown as ToastApi;
  return { toast, errors };
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  vi.restoreAllMocks();
});

describe("PluginComposerPillItems & ComposerPill", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("mounts per (workspaceId, agentId), passes host props, and returns null cleanly with no wrapper gap", () => {
    const seen: { workspaceId: string; agentId: string }[] = [];
    const plugin = makePlugin([
      {
        id: "quiet",
        title: "Quiet",
        Component({ workspaceId, agentId }: PluginComposerPillItemProps) {
          seen.push({ workspaceId, agentId });
          return null;
        },
      },
      {
        id: "active",
        title: "Active pill",
        Component({ workspaceId, agentId }: PluginComposerPillItemProps) {
          return <ComposerPill icon="Inbox" label={`${workspaceId}:${agentId}`} onPress={noop} />;
        },
      },
    ]);
    setInstalledPlugins([plugin]);
    const { toast } = makeToast();

    function Harness() {
      const [agentId, setAgentId] = useState("agent-1");
      const switchToAgent2 = useCallback(() => setAgentId("agent-2"), []);
      return (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Switch agent"
            onPress={switchToAgent2}
          >
            <Text>Switch</Text>
          </Pressable>
          <View testID="track-row" style={rowStyle}>
            <PluginComposerPillItems serverId="host-a" workspaceId="ws-1" agentId={agentId} />
          </View>
        </>
      );
    }

    const container = mount(<Harness />, toast);
    const trackRow = container.querySelector('[data-testid="track-row"]')!;
    // Only the active pill renders a child node; the null item adds no wrapper View.
    expect(trackRow.children).toHaveLength(1);
    expect(seen).toEqual([{ workspaceId: "ws-1", agentId: "agent-1" }]);
    expect(trackRow.textContent).toBe("ws-1:agent-1");

    const switchButton = container.querySelector('[aria-label="Switch agent"]') as HTMLElement;
    act(() => switchButton.click());

    expect(seen).toEqual([
      { workspaceId: "ws-1", agentId: "agent-1" },
      { workspaceId: "ws-1", agentId: "agent-2" },
    ]);
    expect(trackRow.textContent).toBe("ws-1:agent-2");
  });

  it("isolates throwing items behind SurfaceErrorBoundary while siblings remain visible", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const plugin = makePlugin([
      {
        id: "broken",
        title: "Broken",
        Component() {
          throw new Error("pill exploded");
        },
      },
      {
        id: "healthy",
        title: "Healthy",
        Component() {
          return <ComposerPill icon="Check" label="Healthy" onPress={noop} />;
        },
      },
    ]);
    setInstalledPlugins([plugin]);
    const { toast } = makeToast();

    const container = mount(
      <View testID="track-row" style={rowStyle}>
        <PluginComposerPillItems serverId="host-a" workspaceId="ws-1" agentId="agent-1" />
      </View>,
      toast,
    );
    const trackRow = container.querySelector('[data-testid="track-row"]')!;
    expect(trackRow.children).toHaveLength(1);
    expect(trackRow.textContent).toBe("Healthy");
  });

  it("handles pending-promise busy state, prevents double presses, reports errors in toast, and allows retry", async () => {
    let finish = () => {};
    let attempt = 0;
    const plugin = makePlugin([
      {
        id: "run",
        title: "Run check",
        Component() {
          const handleRunPress = useCallback(() => {
            attempt += 1;
            if (attempt === 1) return Promise.reject(new Error("Check failed"));
            return new Promise<void>((resolve) => {
              finish = resolve;
            });
          }, []);
          return (
            <ComposerPill
              icon="Play"
              label="Run"
              title="Run check tooltip"
              onPress={handleRunPress}
            />
          );
        },
      },
    ]);
    setInstalledPlugins([plugin]);
    const { toast, errors } = makeToast();

    const container = mount(
      <PluginComposerPillItems serverId="host-a" workspaceId="ws-1" agentId="agent-1" />,
      toast,
    );
    const pill = container.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-run"]',
    ) as HTMLElement;
    expect(pill).toBeTruthy();
    expect(pill.getAttribute("aria-label")).toBe("Run check tooltip");

    // First attempt rejects -> error toast shown, pill recovers for retry.
    await act(async () => {
      pill.click();
    });
    expect(errors).toEqual(["Check failed"]);
    expect(pill.getAttribute("aria-disabled")).not.toBe("true");

    // Second attempt stays pending -> blocks repeated press until settled.
    act(() => {
      pill.click();
    });
    expect(pill.getAttribute("aria-disabled")).toBe("true");
    expect(pill.getAttribute("aria-busy")).toBe("true");
    act(() => {
      pill.click();
    });
    expect(attempt).toBe(2);

    await act(async () => {
      finish();
    });
    expect(pill.getAttribute("aria-disabled")).not.toBe("true");
    expect(pill.getAttribute("aria-busy")).not.toBe("true");
  });

  it("anchors openPopover above the pill on desktop, provides plugin environment, and navigates via openScreen", async () => {
    const pushSpy = vi.spyOn(router, "push").mockImplementation(() => {});
    vi.spyOn(connectedPluginHosts, "getSnapshot").mockReturnValue(["host-a"]);
    useSessionStore.getState().initializeSession("host-a", null);
    seedSessionWorkspaces(
      "host-a",
      new Map([["ws-1", { ...workspaceFixture, id: "ws-1", name: "My Workspace" }]]),
    );

    function PopoverBody({ theme, close, openScreen }: PluginPopoverProps) {
      // Reads from PluginInstallationProvider inside the portal.
      const workspace = useWorkspace("ws-1", (entry) => entry.name);
      const titleStyle = useMemo(
        () => ({ color: theme.colors.foreground }),
        [theme.colors.foreground],
      );
      const handleOpenDetails = useCallback(
        () => openScreen({ screenId: "details", params: { tab: "inbox" } }),
        [openScreen],
      );
      return (
        <View style={popoverContainerStyle}>
          <Text testID="popover-title" style={titleStyle}>
            Inbox popover ({workspace ?? "no-ws"})
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open details screen"
            onPress={handleOpenDetails}
          >
            <Text>Open screen</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel="Close popover" onPress={close}>
            <Text>Close</Text>
          </Pressable>
        </View>
      );
    }

    const plugin = makePlugin([
      {
        id: "inbox",
        title: "Inbox",
        Component({ openPopover }: PluginComposerPillItemProps) {
          const handleOpenPopover = useCallback(() => openPopover(PopoverBody), [openPopover]);
          return <ComposerPill icon="Inbox" label="2 decisions" onPress={handleOpenPopover} />;
        },
      },
    ]);
    setInstalledPlugins([plugin]);
    const { toast } = makeToast();

    const container = mount(
      <View style={anchoredWrapperStyle}>
        <PluginComposerPillItems serverId="host-a" workspaceId="ws-1" agentId="agent-1" />
      </View>,
      toast,
    );

    const pill = container.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-inbox"]',
    ) as HTMLElement;
    act(() => pill.click());

    await expect
      .poll(() => document.querySelector('[data-testid="popover-title"]')?.textContent)
      .toBe("Inbox popover (My Workspace)");

    const pillRect = pill.getBoundingClientRect();
    const popoverSurface = document.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-inbox-popover"]',
    ) as HTMLElement;
    expect(popoverSurface).toBeTruthy();
    await expect
      .poll(() => popoverSurface.getBoundingClientRect().bottom <= pillRect.top + 1)
      .toBe(true);

    // Clicking openScreen from inside the popover closes it and navigates.
    const openScreenBtn = document.querySelector(
      '[aria-label="Open details screen"]',
    ) as HTMLElement;
    act(() => openScreenBtn.click());

    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(String(pushSpy.mock.calls[0]?.[0])).toContain(
      "/h/host-a/plugin/inbox-plugin/surface/details",
    );
    await expect.poll(() => document.querySelector('[data-testid="popover-title"]')).toBeNull();
  });

  it("passes navigation to pill items and closes the open popover after navigating", async () => {
    const navigateSpy = vi.spyOn(router, "navigate").mockImplementation(() => {});
    function PopoverBody() {
      return <Text testID="navigating-popover">Open</Text>;
    }

    const plugin = makePlugin([
      {
        id: "navigating",
        title: "Navigating",
        Component({ openPopover, navigation }: PluginComposerPillItemProps) {
          const handleOpen = useCallback(() => openPopover(PopoverBody), [openPopover]);
          const handleNavigate = useCallback(
            () => navigation?.openAgent({ agentId: "agent-2" }),
            [navigation],
          );
          return (
            <>
              <ComposerPill icon="Inbox" label="Popover" onPress={handleOpen} />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open agent from pill"
                onPress={handleNavigate}
              >
                <Text>Open agent</Text>
              </Pressable>
            </>
          );
        },
      },
    ]);
    setInstalledPlugins([plugin]);
    const { toast } = makeToast();

    const container = mount(
      <PluginComposerPillItems serverId="host-a" workspaceId="ws-1" agentId="agent-1" />,
      toast,
    );
    const pill = container.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-navigating"]',
    ) as HTMLElement;
    act(() => pill.click());
    await expect
      .poll(() => document.querySelector('[data-testid="navigating-popover"]'))
      .not.toBeNull();

    const openAgent = container.querySelector('[aria-label="Open agent from pill"]') as HTMLElement;
    act(() => openAgent.click());

    expect(navigateSpy).toHaveBeenCalledWith(buildHostAgentDetailRoute("host-a", "agent-2"));
    await expect
      .poll(() => document.querySelector('[data-testid="navigating-popover"]'))
      .toBeNull();
  });

  it("passes navigation to a pill's popover and closes it after navigating", async () => {
    const navigateSpy = vi.spyOn(router, "navigate").mockImplementation(() => {});
    function PopoverBody({ navigation }: PluginComposerPillPopoverProps) {
      const handleNavigate = useCallback(
        () => navigation?.openAgent({ agentId: "agent-2" }),
        [navigation],
      );
      return (
        <Pressable testID="popover-open-agent" accessibilityRole="button" onPress={handleNavigate}>
          <Text>Open agent</Text>
        </Pressable>
      );
    }
    const plugin = makePlugin([
      {
        id: "navigating",
        title: "Navigating",
        Component({ openPopover }: PluginComposerPillItemProps) {
          const handleOpen = useCallback(() => openPopover(PopoverBody), [openPopover]);
          return <ComposerPill icon="Inbox" label="Popover" onPress={handleOpen} />;
        },
      },
    ]);
    setInstalledPlugins([plugin]);

    const container = mount(
      <PluginComposerPillItems serverId="host-a" workspaceId="ws-1" agentId="agent-1" />,
      makeToast().toast,
    );
    const pill = container.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-navigating"]',
    ) as HTMLElement;
    act(() => pill.click());
    await expect
      .poll(() => document.querySelector('[data-testid="popover-open-agent"]'))
      .not.toBeNull();

    const openAgent = document.querySelector('[data-testid="popover-open-agent"]') as HTMLElement;
    act(() => openAgent.click());

    expect(navigateSpy).toHaveBeenCalledWith(buildHostAgentDetailRoute("host-a", "agent-2"));
    await expect
      .poll(() => document.querySelector('[data-testid="popover-open-agent"]'))
      .toBeNull();
  });

  it("hands the pill's workspaceId and agentId to its popover and the code blocks in it", async () => {
    vi.spyOn(connectedPluginHosts, "getSnapshot").mockReturnValue(["host-a"]);

    function ScopedBody({ workspaceId, agentId }: PluginComposerPillPopoverProps) {
      return (
        <>
          <Text testID="scoped-popover">{`${workspaceId}:${agentId}`}</Text>
          <Markdown>{"```chart\na,b\n```"}</Markdown>
        </>
      );
    }

    const plugin = makePlugin([
      {
        id: "scoped",
        title: "Scoped",
        Component({ openPopover }: PluginComposerPillItemProps) {
          const handleOpen = useCallback(() => openPopover(ScopedBody), [openPopover]);
          return <ComposerPill icon="Inbox" label="Scoped" onPress={handleOpen} />;
        },
      },
    ]);
    plugin.codeBlockRenderers.push({
      id: "chart",
      languages: ["chart"],
      render: (input) => <Text testID="chart">{input.context}</Text>,
    });
    setInstalledPlugins([plugin]);
    const { toast } = makeToast();

    const container = mount(
      <PluginComposerPillItems serverId="host-a" workspaceId="ws-1" agentId="agent-1" />,
      toast,
    );
    const pill = container.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-scoped"]',
    ) as HTMLElement;
    act(() => pill.click());

    await expect
      .poll(() => document.querySelector('[data-testid="scoped-popover"]')?.textContent)
      .toBe("ws-1:agent-1");
    await expect
      .poll(() => document.querySelector('[data-testid="chart"]')?.textContent)
      .toBe("agent");
  });

  it("ignores presses when disabled and reports synchronous throws in toast", () => {
    let pressed = 0;
    const plugin = makePlugin([
      {
        id: "disabled-pill",
        title: "Disabled",
        Component() {
          const incrementPressed = useCallback(() => {
            pressed += 1;
          }, []);
          return <ComposerPill icon="Check" label="Locked" disabled onPress={incrementPressed} />;
        },
      },
      {
        id: "throws-sync",
        title: "Throws",
        Component() {
          return <ComposerPill icon="Check" label="Explode" onPress={explodeSync} />;
        },
      },
    ]);
    setInstalledPlugins([plugin]);
    const { toast, errors } = makeToast();

    const container = mount(
      <PluginComposerPillItems serverId="host-a" workspaceId="ws-1" agentId="agent-1" />,
      toast,
    );
    const disabledPill = container.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-disabled-pill"]',
    ) as HTMLElement;
    expect(disabledPill.getAttribute("aria-disabled")).toBe("true");
    act(() => disabledPill.click());
    expect(pressed).toBe(0);

    const syncPill = container.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-throws-sync"]',
    ) as HTMLElement;
    act(() => syncPill.click());
    expect(errors).toEqual(["Sync boom"]);
  });

  it("anchors openPopover above fallbackAnchorRef when an item opens without a mounted ComposerPill", async () => {
    function FallbackPopoverBody() {
      return <Text testID="fallback-popover-body">Opened from effect</Text>;
    }

    const plugin = makePlugin([
      {
        id: "effect-only",
        title: "Effect only",
        Component({ openPopover }: PluginComposerPillItemProps) {
          useEffect(() => {
            openPopover(FallbackPopoverBody);
          }, [openPopover]);
          return null;
        },
      },
    ]);
    setInstalledPlugins([plugin]);
    const { toast } = makeToast();

    function FallbackHarness() {
      const fallbackAnchorRef = useRef<View | null>(null);
      return (
        <View ref={fallbackAnchorRef} testID="fallback-anchor" style={anchoredWrapperStyle}>
          <PluginComposerPillItems
            serverId="host-a"
            workspaceId="ws-1"
            agentId="agent-1"
            fallbackAnchorRef={fallbackAnchorRef}
          />
        </View>
      );
    }

    const container = mount(<FallbackHarness />, toast);
    const anchor = container.querySelector('[data-testid="fallback-anchor"]') as HTMLElement;
    await expect
      .poll(() => document.querySelector('[data-testid="fallback-popover-body"]')?.textContent)
      .toBe("Opened from effect");
    const popoverSurface = document.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-effect-only-popover"]',
    ) as HTMLElement;
    expect(popoverSurface).toBeTruthy();
    await expect
      .poll(
        () =>
          popoverSurface.getBoundingClientRect().bottom <= anchor.getBoundingClientRect().top + 1,
      )
      .toBe(true);
  });

  it("renders openPopover on a raw bounded canvas with 0px outer padding, pinning header/footer while ScrollView scrolls", async () => {
    function TallRawPopover() {
      return (
        <View style={rawPopoverRootStyle}>
          <View testID="raw-popover-header" style={rawPopoverHeaderStyle}>
            <Text>Header</Text>
          </View>
          <ScrollView testID="raw-popover-scroll" style={rawPopoverScrollStyle}>
            {Array.from({ length: 30 }, (_, index) => (
              <View key={index} testID={`raw-popover-row-${index}`} style={rawPopoverRowStyle}>
                <Text>{`Decision ${index}`}</Text>
              </View>
            ))}
          </ScrollView>
          <View testID="raw-popover-footer" style={rawPopoverFooterStyle}>
            <Text>Submit</Text>
          </View>
        </View>
      );
    }

    const plugin = makePlugin([
      {
        id: "tall",
        title: "Tall",
        Component({ openPopover }: PluginComposerPillItemProps) {
          const handleOpen = useCallback(() => openPopover(TallRawPopover), [openPopover]);
          return <ComposerPill icon="Inbox" label="Tall popover" onPress={handleOpen} />;
        },
      },
    ]);
    setInstalledPlugins([plugin]);
    const { toast } = makeToast();

    const container = mount(
      <View style={anchoredWrapperStyle}>
        <PluginComposerPillItems serverId="host-a" workspaceId="ws-1" agentId="agent-1" />
      </View>,
      toast,
    );

    const pill = container.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-tall"]',
    ) as HTMLElement;
    act(() => pill.click());

    await expect
      .poll(() => document.querySelector('[data-testid="raw-popover-header"]'))
      .not.toBeNull();

    const surface = document.querySelector(
      '[data-testid="plugin-composer-pill-inbox-plugin-tall-popover"]',
    ) as HTMLElement;
    const header = document.querySelector('[data-testid="raw-popover-header"]') as HTMLElement;
    const footer = document.querySelector('[data-testid="raw-popover-footer"]') as HTMLElement;
    const scroller = document.querySelector('[data-testid="raw-popover-scroll"]') as HTMLElement;

    await expect.poll(() => surface.getBoundingClientRect().top > 0).toBe(true);

    const surfaceRect = surface.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const footerRect = footer.getBoundingClientRect();

    expect(surfaceRect.height).toBeLessThanOrEqual(441);
    expect(Math.abs(headerRect.top - surfaceRect.top - 1)).toBeLessThanOrEqual(1);
    expect(Math.abs(surfaceRect.bottom - footerRect.bottom - 1)).toBeLessThanOrEqual(1);
    expect(Math.abs(headerRect.left - surfaceRect.left - 1)).toBeLessThanOrEqual(1);
    expect(Math.abs(surfaceRect.right - headerRect.right - 1)).toBeLessThanOrEqual(1);

    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight + 1);
  });

  it("places leading, default, and trailing pills around built-in tracks in ascending order across declarative and imperative pills", () => {
    const plugin = makePlugin([
      {
        id: "trail-late",
        title: "Trail late",
        order: 20,
        Component: () => <ComposerPill icon="Inbox" label="Trail 20" onPress={noop} />,
      },
      {
        id: "lead-zero",
        title: "Default item",
        Component: () => <ComposerPill icon="Inbox" label="Default item" onPress={noop} />,
      },
      {
        id: "lead-early",
        title: "Lead early",
        order: -10,
        Component: () => <ComposerPill icon="Inbox" label="Lead -10" onPress={noop} />,
      },
      {
        id: "trail-mid",
        title: "Trail mid",
        order: 10,
        Component: () => <ComposerPill icon="Inbox" label="Trail 10 item" onPress={noop} />,
      },
    ]);
    setInstalledPlugins([plugin]);

    const registrations = [
      pluginButtonStore.addComposerPill(plugin, {
        id: "imp-trail-tie",
        workspaceId: "ws-1",
        agentId: "agent-1",
        order: 10,
        button: {
          title: "Trail 10 button",
          label: "Trail 10 button",
          icon: "Scan",
          behavior: { kind: "action", onPress: noop },
        },
      }),
      pluginButtonStore.addComposerPill(plugin, {
        id: "imp-trail-first",
        workspaceId: "ws-1",
        agentId: "agent-1",
        order: 5,
        button: {
          title: "Trail 5 button",
          label: "Trail 5 button",
          icon: "Scan",
          behavior: { kind: "action", onPress: noop },
        },
      }),
      pluginButtonStore.addComposerPill(plugin, {
        id: "imp-lead",
        workspaceId: "ws-1",
        agentId: "agent-1",
        order: -2,
        button: {
          title: "Lead -2 button",
          label: "Lead -2 button",
          icon: "Scan",
          behavior: { kind: "action", onPress: noop },
        },
      }),
      pluginButtonStore.addComposerPill(plugin, {
        id: "imp-default",
        workspaceId: "ws-1",
        agentId: "agent-1",
        button: {
          title: "Default button",
          label: "Default button",
          icon: "Scan",
          behavior: { kind: "action", onPress: noop },
        },
      }),
    ];

    try {
      const { toast } = makeToast();
      const container = mount(
        <View style={rowStyle} testID="ordered-track">
          <PluginComposerTrackPills
            serverId="host-a"
            workspaceId="ws-1"
            agentId="agent-1"
            compact={false}
            slot="leading"
          />
          <Text testID="builtin-tasks">Built-in tasks</Text>
          <PluginComposerTrackPills
            serverId="host-a"
            workspaceId="ws-1"
            agentId="agent-1"
            compact={false}
            slot="default"
          />
          <Text testID="builtin-diff">Built-in diff</Text>
          <PluginComposerTrackPills
            serverId="host-a"
            workspaceId="ws-1"
            agentId="agent-1"
            compact={false}
            slot="trailing"
          />
        </View>,
        toast,
      );

      const track = container.querySelector('[data-testid="ordered-track"]') as HTMLElement;
      const labels = Array.from(track.children).map((node) => node.textContent?.trim());
      expect(labels).toEqual([
        "Lead -10",
        "Lead -2 button",
        "Built-in tasks",
        "Default item",
        "Default button",
        "Built-in diff",
        "Trail 5 button",
        "Trail 10 item",
        "Trail 10 button",
        "Trail 20",
      ]);
    } finally {
      for (const registration of registrations) registration.remove();
    }
  });
});
