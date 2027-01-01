import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { NavigationContainer } from "expo-router/react-navigation";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { queryClient } from "@/data/query-client";
import { i18n } from "@/i18n/i18next";
import { settingsPresentation } from "@/navigation/settings-presentation/session";
import { HostRuntimeStore, HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { createConnectedHostClient, createHostConnection } from "@/test/connected-host";
import { defaultHostAppearance } from "@/hosts/appearance";
import { HostPagesList, SettingsRail, SettingsRootList } from "./index";

const ALPHA_CONNECTION_SELECTION = { serverId: "alpha", page: "connection" as const };
const SAFE_AREA_METRICS = {
  frame: { x: 0, y: 0, width: 1280, height: 900 },
  insets: { top: 0, left: 0, right: 0, bottom: 0 },
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let activeStore: HostRuntimeStore | null = null;
let restoreHosts: (() => void) | null = null;

import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useSessionStore } from "@/stores/session-store";

async function createStoreWithHosts(
  hosts: Array<{ serverId: string; label: string; offline?: boolean }>,
): Promise<HostRuntimeStore> {
  const data = new Map<string, string>();
  const clients = new Map<
    string,
    { client: DaemonClient; connection: ReturnType<typeof createHostConnection> }
  >();
  for (const host of hosts) {
    const connection = createHostConnection();
    clients.set(host.serverId, {
      connection,
      client: createConnectedHostClient({
        serverId: host.serverId,
        connection,
        features: { mcpServer: true },
      }),
    });
  }
  const store = new HostRuntimeStore({
    storage: {
      getItem: async (key) => data.get(key) ?? null,
      setItem: async (key, value) => {
        data.set(key, value);
      },
      removeItem: async (key) => {
        data.delete(key);
      },
    },
    deps: {
      getClientId: async () => "settings-nav-test",
      createClient: () => {
        throw new Error("Unexpected createClient");
      },
      connectToDaemon: async (input) => {
        const entry = clients.get(input.host.serverId);
        if (!entry) throw new Error(`Missing fake client for ${input.host.serverId}`);
        return {
          client: entry.client,
          serverId: input.host.serverId,
          hostname: input.host.label,
        };
      },
      mountClientHandlers: () => () => {},
    },
  });
  activeStore = store;
  restoreHosts = store.seedLoadedHostsForTests(
    hosts.map((host) => ({
      serverId: host.serverId,
      label: host.label,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [
        {
          id: `conn-${host.serverId}`,
          type: "directTcp",
          endpoint: "127.0.0.1:1",
          useTls: false,
        },
      ],
      preferredConnectionId: `conn-${host.serverId}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })),
  );
  await vi.waitFor(() => {
    for (const host of hosts) {
      expect(store.getSnapshot(host.serverId)?.connectionStatus).toBe("online");
      expect(useSessionStore.getState().sessions[host.serverId]?.hasRestoredCachedDirectory).toBe(
        true,
      );
    }
  });
  for (const host of hosts) {
    if (host.offline) {
      clients.get(host.serverId)?.connection.disconnect();
    }
  }
  await vi.waitFor(() => {
    for (const host of hosts) {
      const snapshot = store.getSnapshot(host.serverId);
      if (host.offline) {
        expect(snapshot?.hasEverSettledConnection).toBe(true);
        expect(snapshot?.connectionStatus).not.toBe("online");
      } else {
        expect(snapshot?.connectionStatus).toBe("online");
      }
    }
  });
  return store;
}

function mount(element: React.ReactElement, store: HostRuntimeStore) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <NavigationContainer>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <HostRuntimeStoreProvider store={store}>
            <QueryClientProvider client={queryClient}>
              <I18nextProvider i18n={i18n}>
                <ToastProvider>{element}</ToastProvider>
              </I18nextProvider>
            </QueryClientProvider>
          </HostRuntimeStoreProvider>
        </SafeAreaProvider>
      </NavigationContainer>,
    );
  });
}

function byTestId(testID: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testID}"]`);
}

function requireTestId(testID: string): HTMLElement {
  const el = byTestId(testID);
  if (!el) throw new Error(`Expected element with data-testid="${testID}"`);
  return el;
}

function hasArrowUpRightIcon(el: HTMLElement): boolean {
  // In Vitest browser mode, lucide-react-native icons render as spans with data-icon ending in ArrowUpRight.
  return Array.from(el.querySelectorAll("[data-icon], svg")).some((node) => {
    const iconName = node.getAttribute("data-icon") ?? "";
    return (
      iconName.endsWith("ArrowUpRight") ||
      iconName.includes("arrow-up-right") ||
      node.classList.contains("lucide-arrow-up-right")
    );
  });
}

function isAfterInDom(first: Element, second: Element): boolean {
  return Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
}

beforeEach(() => {
  settingsPresentation.closeRailHost();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  restoreHosts?.();
  activeStore?.dispose();
  queryClient.clear();
  root = null;
  container = null;
  restoreHosts = null;
  activeStore = null;
});

describe("Settings global Plugins entry", () => {
  it("wide SettingsRail omits Plugins from host sections and shows one undimmed Plugins ↗ row after Hosts", async () => {
    const store = await createStoreWithHosts([
      { serverId: "alpha", label: "Alpha", offline: true },
      { serverId: "beta", label: "Beta", offline: true },
    ]);
    activeStore = store;
    settingsPresentation.openRailHost("alpha");
    const onOpenPlugins = vi.fn();

    mount(
      <SettingsRail
        selection={ALPHA_CONNECTION_SELECTION}
        onOpenAppPage={vi.fn()}
        onOpenHostPage={vi.fn()}
        onOpenHost={vi.fn()}
        onOpenPlugins={onOpenPlugins}
        onAddHost={vi.fn()}
        onBackToWorkspace={vi.fn()}
      />,
      store,
    );

    expect(byTestId("settings-host-alpha")).not.toBeNull();
    expect(byTestId("settings-host-beta")).not.toBeNull();
    expect(byTestId("settings-host-section-plugins")).toBeNull();
    expect(byTestId("settings-host-section-terminals")).not.toBeNull();
    expect(byTestId("settings-host-section-devices")).not.toBeNull();
    // Host pages other than Connection are dimmed when the host is offline.
    const terminalsButton = requireTestId("settings-host-section-terminals");
    expect(terminalsButton.getAttribute("aria-disabled")).toBe("true");
    expect(
      Number(getComputedStyle(terminalsButton.parentElement ?? terminalsButton).opacity),
    ).toBeLessThan(1);

    const addHost = requireTestId("settings-add-host");
    const pluginsRow = requireTestId("settings-plugins");
    expect(document.querySelectorAll('[data-testid="settings-plugins"]')).toHaveLength(1);
    expect(isAfterInDom(addHost, pluginsRow)).toBe(true);
    expect(pluginsRow.getAttribute("aria-disabled")).not.toBe("true");
    expect(Number(getComputedStyle(pluginsRow.parentElement ?? pluginsRow).opacity)).toBe(1);
    expect(hasArrowUpRightIcon(pluginsRow.parentElement ?? pluginsRow)).toBe(true);

    act(() => {
      pluginsRow.click();
    });
    expect(onOpenPlugins).toHaveBeenCalledTimes(1);
  });

  it("phone SettingsRootList shows one undimmed Plugins ↗ row in a separate card after Hosts", async () => {
    const store = await createStoreWithHosts([
      { serverId: "alpha", label: "Alpha", offline: true },
      { serverId: "beta", label: "Beta", offline: true },
    ]);
    activeStore = store;
    const onOpenPlugins = vi.fn();

    mount(
      <SettingsRootList
        onOpenAppPage={vi.fn()}
        onOpenHost={vi.fn()}
        onOpenPlugins={onOpenPlugins}
        onAddHost={vi.fn()}
      />,
      store,
    );

    expect(byTestId("settings-host-alpha")).not.toBeNull();
    expect(byTestId("settings-host-beta")).not.toBeNull();
    const addHost = requireTestId("settings-add-host");
    const pluginsRow = requireTestId("settings-plugins");
    expect(document.querySelectorAll('[data-testid="settings-plugins"]')).toHaveLength(1);
    expect(isAfterInDom(addHost, pluginsRow)).toBe(true);
    expect(pluginsRow.getAttribute("aria-disabled")).not.toBe("true");
    expect(Number(getComputedStyle(pluginsRow.parentElement ?? pluginsRow).opacity)).toBe(1);
    expect(hasArrowUpRightIcon(pluginsRow.parentElement ?? pluginsRow)).toBe(true);

    // Must live in a separate card (island) below the Hosts card, not inside Hosts.
    const addHostCard = addHost.parentElement?.parentElement;
    const pluginsCard = pluginsRow.parentElement?.parentElement;
    expect(addHostCard).not.toBeNull();
    expect(pluginsCard).not.toBeNull();
    expect(pluginsCard).not.toBe(addHostCard);

    act(() => {
      pluginsRow.click();
    });
    expect(onOpenPlugins).toHaveBeenCalledTimes(1);
  });

  it("phone HostPagesList omits Plugins from the host's pages", async () => {
    const store = await createStoreWithHosts([{ serverId: "alpha", label: "Alpha" }]);
    activeStore = store;

    mount(<HostPagesList serverId="alpha" onOpenPage={vi.fn()} />, store);

    expect(byTestId("settings-host-section-terminals")).not.toBeNull();
    expect(byTestId("settings-host-section-devices")).not.toBeNull();
    expect(byTestId("settings-host-section-plugins")).toBeNull();
  });
});
