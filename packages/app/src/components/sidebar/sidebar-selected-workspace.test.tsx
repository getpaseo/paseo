/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { useLocalSearchParams, usePathname } from "expo-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { settingsPresentation } from "@/navigation/settings-presentation/session";
import { setTestBreakpoint } from "../../../test-stubs/react-native-unistyles";
import {
  useSidebarSelectedWorkspace,
  useSidebarWorkspaceHighlightEnabled,
} from "./sidebar-selected-workspace";

describe("sidebar selected workspace", () => {
  afterEach(() => {
    setTestBreakpoint(undefined);
    vi.mocked(usePathname).mockReturnValue("/");
    vi.mocked(useLocalSearchParams).mockReturnValue({});
    act(() => {
      settingsPresentation.enterRoute({ key: "reset", pathname: "/open-project" }, null);
      settingsPresentation.clearSidebarReturn();
    });
  });

  it("prefers the active route workspace and falls back to the Settings sidebar origin on compact", () => {
    const origin = { serverId: "host-a", workspaceId: "ws-origin" };
    setTestBreakpoint("sm");
    vi.mocked(usePathname).mockReturnValue(`/h/${origin.serverId}/workspace/${origin.workspaceId}`);

    const { result, rerender } = renderHook(
      ({ pathname }: { pathname: string }) => ({
        selected: useSidebarSelectedWorkspace(),
        highlighted: useSidebarWorkspaceHighlightEnabled(pathname),
      }),
      { initialProps: { pathname: `/h/${origin.serverId}/workspace/${origin.workspaceId}` } },
    );

    expect(result.current.selected).toEqual(origin);
    expect(result.current.highlighted).toBe(true);

    act(() => {
      settingsPresentation.syncSettledPanel({ target: "agent-list", revision: 1 });
      settingsPresentation.beginSidebarVisit(origin);
      vi.mocked(usePathname).mockReturnValue("/settings");
      settingsPresentation.enterRoute({ key: "settings-root", pathname: "/settings" }, "host-a");
    });
    rerender({ pathname: "/settings" });

    const duringRoot = result.current.selected;
    expect(duringRoot).toEqual(origin);
    expect(result.current.highlighted).toBe(true);

    act(() => {
      settingsPresentation.presentContent();
      vi.mocked(usePathname).mockReturnValue("/settings/appearance");
      settingsPresentation.enterRoute(
        { key: "settings-appearance", pathname: "/settings/appearance" },
        "host-a",
      );
    });
    rerender({ pathname: "/settings/appearance" });

    expect(result.current.selected).toBe(duringRoot);
    expect(result.current.highlighted).toBe(true);

    act(() => {
      settingsPresentation.syncSettledPanel({ target: "agent", revision: 2 });
      settingsPresentation.beginSidebarClose({
        panel: { target: "agent", revision: 2 },
        openSidebar: () => 3,
      });
      vi.mocked(usePathname).mockReturnValue("/settings");
    });
    rerender({ pathname: "/settings" });

    expect(result.current.selected).toBe(duringRoot);
    expect(result.current.highlighted).toBe(true);

    // Wide layouts and non-sidebar Settings visits do not use the compact sidebar fallback.
    act(() => {
      setTestBreakpoint("lg");
    });
    rerender({ pathname: "/settings" });

    expect(result.current.selected).toBeNull();
    expect(result.current.highlighted).toBe(false);
  });

  it("clears selection on non-Settings routes and keeps cold root mounts unhighlighted", () => {
    const origin = { serverId: "host-a", workspaceId: "ws-origin" };
    setTestBreakpoint("sm");
    act(() => {
      settingsPresentation.beginSidebarVisit(origin);
    });

    vi.mocked(usePathname).mockReturnValue("/new");
    const { result, rerender } = renderHook(
      ({ pathname }: { pathname: string }) => ({
        selected: useSidebarSelectedWorkspace(),
        highlighted: useSidebarWorkspaceHighlightEnabled(pathname),
      }),
      { initialProps: { pathname: "/new" } },
    );
    expect(result.current.selected).toBeNull();
    expect(result.current.highlighted).toBe(false);

    vi.mocked(usePathname).mockReturnValue("/schedules");
    rerender({ pathname: "/schedules" });
    expect(result.current.selected).toBeNull();
    expect(result.current.highlighted).toBe(false);

    vi.mocked(usePathname).mockReturnValue("/");
    vi.mocked(useLocalSearchParams).mockReturnValue({
      serverId: "host-a",
      workspaceId: "ws-origin",
    });
    rerender({ pathname: "/" });
    expect(result.current.selected).toEqual(origin);
    expect(result.current.highlighted).toBe(false);
  });
});
