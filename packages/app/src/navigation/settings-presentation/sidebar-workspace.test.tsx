/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { usePathname } from "expo-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setTestBreakpoint } from "../../../test-stubs/react-native-unistyles";
import { settingsPresentation } from "./session";
import { useSettingsSidebarPresentation, useSettingsSidebarWorkspace } from "./sidebar-workspace";

describe("settings sidebar presentation hooks", () => {
  afterEach(() => {
    setTestBreakpoint(undefined);
    vi.mocked(usePathname).mockReturnValue("/");
    act(() => {
      settingsPresentation.enterRoute({ key: "reset", pathname: "/open-project" }, null);
      settingsPresentation.clearSidebarReturn();
    });
  });

  it("suspends the compact sidebar and exposes its origin only on Settings routes during a sidebar visit", () => {
    const origin = { serverId: "host-a", workspaceId: "ws-origin" };
    setTestBreakpoint("sm");
    vi.mocked(usePathname).mockReturnValue("/settings");

    const { result, rerender } = renderHook(
      ({ presentation }: { presentation: "overlay" | "dock" }) => ({
        presentation: useSettingsSidebarPresentation(presentation),
        workspace: useSettingsSidebarWorkspace(),
      }),
      { initialProps: { presentation: "overlay" } },
    );

    // Without a sidebar visit, compact Settings uses the caller's presentation and no origin.
    expect(result.current.presentation).toBe("overlay");
    expect(result.current.workspace).toBeNull();

    act(() => {
      settingsPresentation.beginSidebarVisit(origin);
    });
    rerender({ presentation: "overlay" });
    expect(result.current.presentation).toBe("suspended");
    expect(result.current.workspace).toEqual(origin);

    vi.mocked(usePathname).mockReturnValue("/settings/appearance");
    rerender({ presentation: "overlay" });
    expect(result.current.presentation).toBe("suspended");
    expect(result.current.workspace).toEqual(origin);

    // Wide layouts keep their caller presentation (e.g. dock) and drop the mobile origin.
    setTestBreakpoint("lg");
    rerender({ presentation: "dock" });
    expect(result.current.presentation).toBe("dock");
    expect(result.current.workspace).toBeNull();

    // Non-Settings routes do not suspend even while compact.
    setTestBreakpoint("sm");
    vi.mocked(usePathname).mockReturnValue("/new");
    rerender({ presentation: "overlay" });
    expect(result.current.presentation).toBe("overlay");
    expect(result.current.workspace).toBeNull();
  });
});
