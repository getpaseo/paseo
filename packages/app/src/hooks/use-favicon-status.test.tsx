/**
 * @vitest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFaviconStatus } from "./use-favicon-status";

const setBadgeCount = vi.fn((_count?: number) => Promise.resolve());
const sessionState = vi.hoisted(() => ({
  current: { sessions: {} } as {
    sessions: Record<
      string,
      {
        agents: Map<string, unknown>;
        workspaces: Map<string, { status: string; background?: boolean }>;
      }
    >;
  },
  listeners: new Set<() => void>(),
}));
const sidebarState = vi.hoisted(() => ({
  current: { showBackground: false, hostFilters: [] as string[] },
  listeners: new Set<() => void>(),
}));

vi.mock("@/constants/layout", () => ({ getIsElectronRuntimeMac: () => true }));
vi.mock("@/constants/platform", () => ({ isNative: false }));
vi.mock("./use-directory-demand", () => ({ useAllDirectoryDemand: () => {} }));
vi.mock("@/desktop/host", () => ({
  getDesktopHost: () => ({
    window: { getCurrentWindow: () => ({ setBadgeCount }) },
  }),
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => [{ serverId: "srv_visible" }, { serverId: "srv_hidden" }],
}));
vi.mock("@/stores/session-store", async () => {
  const React = await import("react");
  return {
    useSessionStore: <T,>(selector: (state: typeof sessionState.current) => T) =>
      React.useSyncExternalStore(
        (listener) => {
          sessionState.listeners.add(listener);
          return () => sessionState.listeners.delete(listener);
        },
        () => selector(sessionState.current),
      ),
  };
});
vi.mock("@/stores/sidebar-view-store", async () => {
  const React = await import("react");
  return {
    useSidebarViewStore: <T,>(selector: (state: typeof sidebarState.current) => T) =>
      React.useSyncExternalStore(
        (listener) => {
          sidebarState.listeners.add(listener);
          return () => sidebarState.listeners.delete(listener);
        },
        () => selector(sidebarState.current),
      ),
  };
});

function workspace(id: string, status: string, background = false) {
  return [id, { status, background }] as const;
}

function session(...workspaces: ReturnType<typeof workspace>[]) {
  return {
    agents: new Map<string, unknown>(),
    workspaces: new Map(workspaces),
  };
}

function setSidebar(next: Partial<typeof sidebarState.current>) {
  sidebarState.current = { ...sidebarState.current, ...next };
  for (const listener of sidebarState.listeners) listener();
}

describe("useFaviconStatus", () => {
  beforeEach(() => {
    setBadgeCount.mockClear();
    sessionState.listeners.clear();
    sidebarState.listeners.clear();
    sidebarState.current = { showBackground: false, hostFilters: ["srv_visible"] };
    sessionState.current = {
      sessions: {
        srv_visible: session(workspace("v1", "attention")),
        srv_hidden: session(workspace("h1", "attention"), workspace("h2", "failed")),
      },
    };
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  it("updates the macOS dock badge when the sidebar host filter changes", async () => {
    const { unmount } = renderHook(() => useFaviconStatus());

    await waitFor(() => expect(setBadgeCount).toHaveBeenLastCalledWith(1));

    act(() => setSidebar({ hostFilters: ["srv_hidden"] }));
    await waitFor(() => expect(setBadgeCount).toHaveBeenLastCalledWith(2));

    act(() => setSidebar({ hostFilters: [] }));
    await waitFor(() => expect(setBadgeCount).toHaveBeenLastCalledWith(3));

    unmount();
  });
});
