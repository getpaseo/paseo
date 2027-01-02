import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View, type ViewStyle } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { useAppSettings } from "@/hooks/use-settings";
import {
  APP_SETTINGS_QUERY_KEY,
  DEFAULT_CLIENT_SETTINGS,
  type SubagentsPillChoice,
} from "@/hooks/use-settings/storage";
import { emptyPluginContributions } from "../empty-contributions";
import { pluginRegistry } from "../registry";
import type { InstalledPlugin, PluginComposerPillItemContribution } from "../types";
import { ComposerPill, PluginComposerPillItems, PluginSubagentsPillSlot } from "./index";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const noop = () => {};
const rowStyle: ViewStyle = { flexDirection: "row" };
const toast = { show: vi.fn(), error: vi.fn() } as unknown as ToastApi;
const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactNode, subagentsPill: SubagentsPillChoice): HTMLDivElement {
  const queryClient = new QueryClient();
  queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
    ...DEFAULT_CLIENT_SETTINGS,
    subagentsPill,
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider>
          <ToastApiProvider api={toast}>
            <View testID="track-row" style={rowStyle}>
              {node}
            </View>
          </ToastApiProvider>
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

function makePlugin(composerPillItems: PluginComposerPillItemContribution[]): InstalledPlugin {
  return {
    ...emptyPluginContributions(),
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    id: "acme-tree",
    serverId: "host-a",
    clientBundle: "bundle",
    queryClient: new QueryClient(),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: "subagents-pill-slot-test",
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => undefined,
    composerPillItems,
  };
}

function setInstalledPlugins(plugins: InstalledPlugin[]) {
  vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue(plugins);
  vi.spyOn(pluginRegistry, "subscribe").mockImplementation(() => () => {});
}

const paseoPill = <Text testID="paseo-subagents">2 working</Text>;

function SettingsProbe() {
  return <Text testID="settings-probe">{useAppSettings().settings.subagentsPill}</Text>;
}

function Row({ withItems = false }: { withItems?: boolean }) {
  return (
    <>
      <SettingsProbe />
      <PluginSubagentsPillSlot serverId="host-a" workspaceId="ws-1" agentId="agent-1">
        {paseoPill}
      </PluginSubagentsPillSlot>
      {withItems ? (
        <PluginComposerPillItems serverId="host-a" workspaceId="ws-1" agentId="agent-1" />
      ) : null}
    </>
  );
}

const treeItem: PluginComposerPillItemContribution = {
  id: "agents",
  title: "Agent tree",
  replaces: "subagents",
  Component() {
    return <ComposerPill icon="Inbox" label="Tree" onPress={noop} />;
  },
};

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  vi.restoreAllMocks();
});

describe("PluginSubagentsPillSlot", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("renders Paseo's pill and doesn't mount an offering item that isn't picked", () => {
    const render = vi.fn(() => null);
    setInstalledPlugins([makePlugin([{ ...treeItem, Component: render }])]);
    const container = mount(<Row withItems />, "paseo");
    expect(container.querySelector('[data-testid="paseo-subagents"]')).not.toBeNull();
    // Neither the slot nor the ordinary row mounts it: nothing ever shows twice.
    expect(render).not.toHaveBeenCalled();
  });

  it("puts the picked item in the slot instead of Paseo's pill, once", () => {
    // A throw inside the item would fail open to Paseo's pill; make it loud here.
    const warn = vi.spyOn(console, "warn");
    setInstalledPlugins([makePlugin([treeItem])]);
    const container = mount(<Row withItems />, "acme-tree/agents");
    expect(container.querySelector('[data-testid="settings-probe"]')?.textContent).toBe(
      "acme-tree/agents",
    );
    expect(container.querySelector('[data-testid="paseo-subagents"]')).toBeNull();
    const pills = container.querySelectorAll(
      '[data-testid="plugin-composer-pill-acme-tree-agents"]',
    );
    expect(pills).toHaveLength(1);
    expect(pills[0]?.textContent).toBe("Tree");
    expect(warn).not.toHaveBeenCalledWith(
      "[Plugins] Surface render failed",
      expect.anything(),
      expect.anything(),
    );
  });

  it("fails open to Paseo's pill when the picked plugin is missing", () => {
    setInstalledPlugins([]);
    const container = mount(<Row />, "acme-tree/agents");
    expect(container.querySelector('[data-testid="paseo-subagents"]')).not.toBeNull();
  });

  it("fails open to Paseo's pill when the picked item throws", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    setInstalledPlugins([
      makePlugin([
        {
          ...treeItem,
          Component() {
            throw new Error("tree exploded");
          },
        },
      ]),
    ]);
    const container = mount(<Row />, "acme-tree/agents");
    expect(container.querySelector('[data-testid="paseo-subagents"]')).not.toBeNull();
  });

  it("fails open when a segment has an unknown mark", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    setInstalledPlugins([
      makePlugin([
        {
          ...treeItem,
          Component() {
            return (
              <ComposerPill
                icon="Inbox"
                label="Tree"
                // @ts-expect-error -- an unknown mark from an untyped plugin
                segments={[{ mark: "sparkly", text: "3" }]}
                onPress={noop}
              />
            );
          },
        },
      ]),
    ]);
    const container = mount(<Row />, "acme-tree/agents");
    expect(container.querySelector('[data-testid="paseo-subagents"]')).not.toBeNull();
  });

  // The composer keeps its pills mounted while the agent under them changes.
  it("starts the picked item over for the next agent and keeps Paseo's pill mounted", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    setInstalledPlugins([
      makePlugin([
        {
          ...treeItem,
          Component({ agentId }) {
            if (agentId === "agent-1") throw new Error("tree exploded");
            return <ComposerPill icon="Inbox" label="Tree" onPress={noop} />;
          },
        },
      ]),
    ]);
    let paseoPillMounts = 0;
    function PaseoPill() {
      React.useEffect(() => {
        paseoPillMounts += 1;
      }, []);
      return paseoPill;
    }
    let switchAgent: (agentId: string) => void = noop;
    function Switcher() {
      const [agentId, setAgentId] = React.useState("agent-1");
      switchAgent = setAgentId;
      return (
        <PluginSubagentsPillSlot serverId="host-a" workspaceId="ws-1" agentId={agentId}>
          <PaseoPill />
        </PluginSubagentsPillSlot>
      );
    }

    const picked = mount(<Switcher />, "acme-tree/agents");
    expect(picked.querySelector('[data-testid="paseo-subagents"]')).not.toBeNull();
    act(() => switchAgent("agent-2"));
    expect(picked.querySelector('[data-testid="paseo-subagents"]')).toBeNull();
    expect(
      picked.querySelector('[data-testid="plugin-composer-pill-acme-tree-agents"]')?.textContent,
    ).toBe("Tree");

    paseoPillMounts = 0;
    const notPicked = mount(<Switcher />, "paseo");
    act(() => switchAgent("agent-2"));
    expect(notPicked.querySelector('[data-testid="paseo-subagents"]')).not.toBeNull();
    expect(paseoPillMounts).toBe(1);
  });
});

describe("ComposerPill segments", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("draws Paseo's marks with their words in place of icon and label", () => {
    const warn = vi.spyOn(console, "warn");
    setInstalledPlugins([
      makePlugin([
        {
          ...treeItem,
          Component() {
            return (
              <ComposerPill
                icon="Inbox"
                label="ignored"
                segments={[
                  { mark: null, text: "Decision 4m" },
                  { mark: "running", text: "3 working" },
                  { mark: "failed", text: "1 failed" },
                ]}
                onPress={noop}
              />
            );
          },
        },
      ]),
    ]);
    const container = mount(<Row />, "acme-tree/agents");
    const pill = container.querySelector(
      '[data-testid="plugin-composer-pill-acme-tree-agents"]',
    ) as HTMLElement;
    expect(warn).not.toHaveBeenCalledWith(
      "[Plugins] Surface render failed",
      expect.anything(),
      expect.anything(),
    );
    expect(pill.textContent).toBe("Decision 4m3 working1 failed");
    expect(pill.getAttribute("aria-label")).toBe("Decision 4m, 3 working, 1 failed");
    for (const index of [0, 1, 2]) {
      expect(
        container.querySelector(
          `[data-testid="plugin-composer-pill-acme-tree-agents-segments-segment-${index}"]`,
        ),
      ).not.toBeNull();
    }
  });
});
