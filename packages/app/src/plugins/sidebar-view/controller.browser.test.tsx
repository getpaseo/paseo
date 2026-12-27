import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { catalogFixture } from "../catalog-fixture";
import { pluginExecutionApprovals } from "../execution-approval";
import { pluginRegistry } from "../registry";
import { SidebarViewSlot } from "./index";
import { createPluginSidebarViewController, defaultSidebarViewSelectionStore } from "./selection";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

beforeEach(() => vi.stubGlobal("React", React));

const noop = () => {};

const SILENT_TOASTS: ToastApi = {
  show: () => () => {},
  copied: () => {},
  error: () => {},
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  for (const serverId of ["srv-1", "srv-2"]) {
    pluginRegistry.removeHost(serverId);
    pluginExecutionApprovals.clearHost(serverId);
  }
  vi.unstubAllGlobals();
  await defaultSidebarViewSelectionStore.setSelection("default");
});

function installController(serverId: string) {
  pluginExecutionApprovals.setDecision(serverId, "nav-plugin", "approved");
  pluginRegistry.installCatalog(
    serverId,
    [
      catalogFixture({
        id: "nav-plugin",
        requirements: { paseo: ">=0.8.0" },
        clientBundle: `(function(require) {
          const React = require("react");
          const { Text } = require("react-native");
          return { default: function(client) {
            return client.addSidebarView({
              id: "agents",
              title: "Agents View",
              Component: () => React.createElement(Text, null, "Agents on ${serverId}"),
            });
          }};
        })`,
      }),
    ],
    { audio: { play: async () => 0 } },
  );
  const plugin = pluginRegistry.getSnapshot().find((entry) => entry.serverId === serverId);
  if (!plugin) throw new Error(`Missing installation for ${serverId}`);
  return createPluginSidebarViewController({
    serverId: plugin.serverId,
    pluginId: plugin.id,
    isOwnedViewId: (id) => plugin.sidebarViews.some((view) => view.id === id),
    isStopped: () => plugin.lifetime.signal.aborted,
    signal: plugin.lifetime.signal,
    store: defaultSidebarViewSelectionStore,
  });
}

describe("SidebarViewSlot with client.sidebarView controller", () => {
  it("switches between default and two hosts via select, toggle, and selectDefault", async () => {
    const controller = installController("srv-1");
    const otherHost = installController("srv-2");

    const listener = vi.fn();
    const unsubscribe = controller.subscribe(listener);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <ToastApiProvider api={SILENT_TOASTS}>
              <SidebarViewSlot dismiss={noop}>
                <Text>Default Sidebar List</Text>
              </SidebarViewSlot>
            </ToastApiProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );
    });

    // Registering never auto-switches.
    await expect.element(page.getByText("Default Sidebar List")).toBeVisible();
    expect(controller.isActive("agents")).toBe(false);
    expect(controller.isActive("default")).toBe(true);

    await act(async () => {
      await controller.select("agents");
    });
    await expect.element(page.getByText("Agents on srv-1")).toBeVisible();
    expect(controller.isActive("agents")).toBe(true);
    expect(controller.isActive("default")).toBe(false);
    expect(otherHost.isActive("agents")).toBe(false);

    await act(() => otherHost.toggle("agents"));
    await expect.element(page.getByText("Agents on srv-2")).toBeVisible();
    expect(controller.isActive("agents")).toBe(false);
    expect(otherHost.isActive("agents")).toBe(true);

    await act(async () => {
      await otherHost.toggle("agents");
    });
    await expect.element(page.getByText("Default Sidebar List")).toBeVisible();
    expect(controller.isActive("agents")).toBe(false);

    await act(async () => {
      await controller.toggle("agents");
    });
    await expect.element(page.getByText("Agents on srv-1")).toBeVisible();
    expect(controller.isActive("agents")).toBe(true);

    await act(async () => {
      await controller.selectDefault();
    });
    await expect.element(page.getByText("Default Sidebar List")).toBeVisible();
    expect(controller.isActive("default")).toBe(true);
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(4);

    unsubscribe();
  });
});
