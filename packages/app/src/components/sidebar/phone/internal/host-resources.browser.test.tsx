import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import React, { act } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { PhoneHostResources } from "./host-resources.ios";

const drawer = vi.hoisted(() => ({
  visible: false,
  docked: false,
  foreground: true,
  serverId: "mac",
  loading: false,
  read: vi.fn(),
}));

vi.mock("@/mobile-panels/provider", () => ({ useIsMobilePanelActive: () => drawer.visible }));
vi.mock("@/shell-layout/provider", () => ({ useIsLeadingDocked: () => drawer.docked }));
vi.mock("@/hooks/use-app-visible", () => ({ useAppActivelyVisible: () => drawer.foreground }));
vi.mock("@/navigation/route-location", () => ({ useRouteHostId: () => drawer.serverId }));
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => [
    { serverId: "mac", label: "Mac" },
    { serverId: "linux", label: "Linux" },
  ],
  useHostRuntimeConnectionStatuses: () =>
    new Map([
      ["mac", "online"],
      ["linux", "online"],
    ]),
  useHostRuntimeConnectionStatus: () => "online",
  useHostRuntimeStore: () => ({
    getClient: () => ({ getHostResources: drawer.read }),
    getSnapshot: () => ({ connectionStatus: "online" }),
  }),
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: () => ({ features: { hostResources: drawer.serverId === "linux" } }),
}));
vi.mock("@/plugins/registry", () => ({
  useInstalledPlugin: () => (drawer.loading ? null : { invoke: drawer.read }),
  usePluginCatalogStatus: () => (drawer.loading ? "loading" : "ready"),
}));

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  drawer.read.mockReset();
  Object.assign(drawer, {
    visible: false,
    docked: false,
    foreground: true,
    serverId: "mac",
    loading: false,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const drawerStyle = { width: 250 };

function mount() {
  const openHost = vi.fn();
  const client = new QueryClient();
  function tree() {
    return (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <div style={drawerStyle}>
            <PhoneHostResources onOpenHostSettings={openHost} />
            <div data-testid="first-chat">Chat</div>
          </div>
        </QueryClientProvider>
      </I18nextProvider>
    );
  }
  const screen = render(tree());
  return {
    client,
    refresh: () => screen.rerender(tree()),
    chatTop: () => screen.getByTestId("first-chat").getBoundingClientRect().top,
    card: () => screen.getByTestId("sidebar-phone-host-resources"),
  };
}

const current = { cpuPercent: 5, memoryPercent: 31 };
const disks = [{ mount: "/", usedBytes: 123.4e9, totalBytes: 200e9 }];

it("keeps the first chat still while Host Monitor loads, omits storage, refreshes or fails", async () => {
  drawer.loading = true;
  const { client, refresh, card, chatTop } = mount();
  const top = chatTop();
  expect(card().offsetHeight).toBeGreaterThan(0);
  expect(card().textContent).not.toContain("%");
  drawer.visible = true;
  drawer.loading = false;
  drawer.read.mockResolvedValueOnce({ current });
  refresh();
  await waitFor(() => expect(card().textContent).toContain("31%"));
  expect(chatTop()).toBe(top);
  drawer.read.mockResolvedValueOnce({ current, disks });
  await act(() => client.refetchQueries());
  await waitFor(() => expect(card().textContent).toContain("123.4 / 200 GB"));
  expect(chatTop()).toBe(top);
  drawer.read.mockRejectedValueOnce(new Error("host busy"));
  await act(() => client.refetchQueries());
  expect(card().textContent).toContain("123.4 / 200 GB");
  expect(chatTop()).toBe(top);
  drawer.read.mockResolvedValueOnce({ current });
  await act(() => client.refetchQueries());
  await waitFor(() => expect(card().textContent).not.toContain("123.4 / 200 GB"));
  expect(chatTop()).toBe(top);
});

it("pauses while hidden, reuses readings immediately and never borrows another host's data", async () => {
  const { client, refresh, card, chatTop } = mount();
  const top = chatTop();
  expect(drawer.read).not.toHaveBeenCalled();
  drawer.visible = true;
  drawer.read.mockResolvedValueOnce({ current, disks });
  refresh();
  await waitFor(() => expect(card().textContent).toContain("31%"));
  drawer.visible = false;
  refresh();
  expect(chatTop()).toBe(top);
  drawer.visible = true;
  refresh();
  expect(card().textContent).toContain("31%");
  expect(drawer.read).toHaveBeenCalledTimes(1);
  drawer.visible = false;
  drawer.docked = true;
  drawer.foreground = false;
  refresh();
  await act(() => client.invalidateQueries());
  expect(drawer.read).toHaveBeenCalledTimes(1);
  drawer.serverId = "linux";
  refresh();
  expect(card().textContent).toContain("Linux");
  expect(card().textContent).not.toContain("31%");
  drawer.foreground = true;
  drawer.read.mockResolvedValueOnce({ cpuPercent: 9, memoryPercent: 77 });
  refresh();
  await waitFor(() => expect(card().textContent).toContain("77%"));
  expect(chatTop()).toBe(top);
});
