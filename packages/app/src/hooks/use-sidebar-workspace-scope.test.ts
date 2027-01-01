// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useSessionStore } from "@/stores/session-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useSidebarSettingsWorkspaceSortSupported } from "./use-sidebar-workspaces-list";

const hosts = [{ serverId: "current" }, { serverId: "older" }, { serverId: "offline" }];
vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => hosts,
  useHostRegistryLoaded: () => true,
}));

it("checks the selected hosts' handshakes while Settings has no workspace directory demand", async () => {
  const sessions = useSessionStore.getState();
  sessions.initializeSession("current", null);
  sessions.updateSessionServerInfo("current", {
    serverId: "current",
    hostname: null,
    version: null,
    features: { workspaceSortTimes: true },
  });
  sessions.setHasHydratedWorkspaces("current", true);
  sessions.initializeSession("older", null);
  sessions.initializeSession("offline", null);
  sessions.setHasWorkspaceDirectorySnapshot("offline", true);
  sessions.updateSessionServerInfo("older", {
    serverId: "older",
    hostname: null,
    version: "0.8.0",
  });
  const { result } = renderHook(() => useSidebarSettingsWorkspaceSortSupported());
  expect(result.current).toBe(false);
  await act(() => useSidebarViewStore.setState({ hostFilters: ["current"] }));
  expect(result.current).toBe(true);
  await act(() => useSidebarViewStore.setState({ hostFilters: ["older"] }));
  expect(result.current).toBe(false);
  await act(() => useSidebarViewStore.setState({ hostFilters: ["offline"] }));
  expect(result.current).toBe(true);
  await act(() =>
    sessions.updateSessionServerInfo("offline", {
      serverId: "offline",
      hostname: null,
      version: "0.8.0",
    }),
  );
  expect(result.current).toBe(false);
});
