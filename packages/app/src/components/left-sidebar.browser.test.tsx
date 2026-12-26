import { QueryClient } from "@tanstack/react-query";
import React from "react";
import { createRoot } from "react-dom/client";
import { Dimensions } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { defaultHostAppearance } from "@/hosts/appearance";
import { installTestPlugins } from "@/plugins/testing";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { LeadingShellFixture } from "@/shell-layout/testing";
import type { ShellIntent } from "@/shell-layout/types";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";

// App sources compile against the classic JSX runtime, which expects React on the global.
vi.stubGlobal("React", React);

const SERVER_ID = "row-inset-host";
const WORKSPACE_ID = "ws-selected";
const ROW = `[data-testid="sidebar-workspace-row-${SERVER_ID}:${WORKSPACE_ID}"]`;
const ROW_FILL = { flex: 1, flexDirection: "row" } as const;

const WORKSPACE: WorkspaceDescriptor = {
  id: WORKSPACE_ID,
  projectId: "row-inset-project",
  projectDisplayName: "Paseo",
  projectRootPath: "/repo/paseo",
  workspaceDirectory: "/repo/paseo",
  projectKind: "git",
  workspaceKind: "local_checkout",
  name: "Selected workspace",
  status: "done",
  statusEnteredAt: null,
  createdAt: null,
  lastUserMessageAt: null,
  archivingAt: null,
  diffStat: null,
  scripts: [],
  heartbeatCount: 0,
};

const HOST: HostProfile = {
  serverId: SERVER_ID,
  label: SERVER_ID,
  appearance: defaultHostAppearance(),
  lifecycle: {},
  connections: [],
  preferredConnectionId: null,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
};

const INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: true,
  leadingPreferredWidth: 320,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: false,
  hasTopLeftWindowControls: false,
};

const mounted: (() => void)[] = [];
const initialPanelState = usePanelStore.getState();

afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
  useSessionStore.setState({ sessions: {} });
  usePanelStore.setState(initialPanelState, true);
});

async function mountSidebar(input: {
  viewport: { width: number; height: number };
  intent: ShellIntent;
}) {
  const { width, height } = input.viewport;
  await page.viewport(width, height);
  await expect.poll(() => Dimensions.get("window").width).toBe(width);

  const container = document.createElement("div");
  container.style.cssText = `display:flex;width:${width}px;height:${height}px`;
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  const restoreHosts = getHostRuntimeStore().seedLoadedHostsForTests([HOST]);
  useSessionStore.getState().initializeSession(SERVER_ID, null, 1);
  seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, WORKSPACE]]));
  useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
  root.render(
    <LeadingShellFixture
      queryClient={queryClient}
      intent={input.intent}
      initialPathname={`/h/${SERVER_ID}/workspace/${WORKSPACE_ID}`}
      rootStyle={input.viewport}
      rowStyle={ROW_FILL}
    />,
  );
  mounted.push(() => {
    root.unmount();
    container.remove();
    queryClient.clear();
    restoreHosts();
  });

  await expect.poll(() => container.querySelector(ROW)?.getAttribute("aria-selected")).toBe("true");
  return container;
}

/** The space the eye sees on each side of the selected row's highlight. */
function selectedRowInsets(container: HTMLElement) {
  const box = (selector: string) => container.querySelector(selector)?.getBoundingClientRect();
  const row = box(ROW)!;
  const sidebar = box('[data-testid="agent-list-panel"]')!;
  const line = box('[data-testid="dock-divider-right"]');
  return {
    left: row.left - sidebar.left,
    // The sidebar's line lies over its right edge, so it is what the highlight stops short of.
    right: (line?.left ?? sidebar.right) - row.right,
    sidebarWidth: sidebar.width,
    hasLine: line !== undefined,
  };
}

function glyphCenterX(container: HTMLElement, selector: string): number {
  const el = container.querySelector(selector);
  if (!el) throw new Error(`Missing element for ${selector}`);
  const glyph = el.querySelector("[data-icon], svg");
  if (!glyph) throw new Error(`Missing glyph inside ${selector}`);
  const rect = glyph.getBoundingClientRect();
  return (rect.left + rect.right) / 2;
}

describe("LeftSidebar footer glyph rails", () => {
  it.each([
    { label: "default width", width: 320, overflowExpected: false },
    { label: "minimum width", width: 200, overflowExpected: true },
  ])(
    "aligns first and last footer glyphs with top-bar outer rails at $label ($width pt)",
    async ({ width, overflowExpected }) => {
      const container = await mountSidebar({
        viewport: { width: 1280, height: 800 },
        intent: { ...INTENT, leadingPreferredWidth: width },
      });

      await expect
        .poll(() => container.querySelector('[data-testid="sidebar-add-project"]'))
        .not.toBeNull();
      await expect
        .poll(() => container.querySelector('[data-testid="sidebar-settings"]'))
        .not.toBeNull();

      const hasOverflow =
        container.querySelector('[data-testid="sidebar-footer-overflow"]') !== null;
      expect(hasOverflow).toBe(overflowExpected);

      const topLeading = glyphCenterX(container, '[data-testid="menu-button"]');
      const topTrailing = glyphCenterX(container, '[data-testid="sidebar-global-new-workspace"]');
      const footerLeading = glyphCenterX(container, '[data-testid="sidebar-add-project"]');
      const footerTrailing = glyphCenterX(container, '[data-testid="sidebar-settings"]');

      expect(footerLeading).toBeCloseTo(topLeading, 1);
      expect(footerTrailing).toBeCloseTo(topTrailing, 1);
    },
  );

  it("keeps first and last footer glyphs on outer rails when plugin icons overflow", async () => {
    const plugin = "rail-overflow-plugins";
    const bundle = `(function(require) {
      const React = require("react");
      const ui = require("@getpaseo/plugin/client/ui");
      return { default(client) {
        const stops = ["one", "two", "three"].map((id) =>
          client.addSidebarFooterIcon({
            id,
            title: "Plugin " + id,
            Component() {
              return React.createElement(ui.SidebarFooterIcon, { icon: "Bell", onPress() {} });
            },
          }),
        );
        return () => { for (const stop of stops) stop(); };
      } };
    })`;
    const installed = installTestPlugins([{ id: plugin, clientBundle: bundle }], SERVER_ID);
    mounted.push(() => installed.clear());

    const container = await mountSidebar({
      viewport: { width: 1280, height: 800 },
      intent: { ...INTENT, leadingPreferredWidth: 200 },
    });

    await expect
      .poll(() => container.querySelector('[data-testid="sidebar-footer-overflow"]'))
      .not.toBeNull();

    const topLeading = glyphCenterX(container, '[data-testid="menu-button"]');
    const topTrailing = glyphCenterX(container, '[data-testid="sidebar-global-new-workspace"]');
    const footerLeading = glyphCenterX(container, '[data-testid="sidebar-add-project"]');
    const footerTrailing = glyphCenterX(container, '[data-testid="sidebar-settings"]');

    expect(footerLeading).toBeCloseTo(topLeading, 1);
    expect(footerTrailing).toBeCloseTo(topTrailing, 1);

    // Open the overflow menu and prove all three registered plugin icons actually loaded and overflowed.
    await page.getByTestId("sidebar-footer-overflow").click();
    await expect.element(page.getByTestId("sidebar-footer-overflow-menu")).toBeVisible();
    for (const id of ["one", "two", "three"]) {
      await expect.element(page.getByRole("menuitem", { name: `Plugin ${id}` })).toBeVisible();
    }
  });
});

describe("LeftSidebar selected row inset", () => {
  it.each([
    { width: 268, viewport: { width: 669, height: 951 } },
    { width: 318.67, viewport: { width: 951, height: 669 } },
  ])("is equal on both sides of a docked $width pt sidebar", async ({ width, viewport }) => {
    const container = await mountSidebar({
      viewport,
      intent: { ...INTENT, leadingPreferredWidth: width },
    });

    const insets = selectedRowInsets(container);
    expect(insets.hasLine).toBe(true);
    expect(insets.sidebarWidth).toBeCloseTo(width, 1);
    expect(insets.left).toBeCloseTo(8, 1);
    expect(insets.right).toBeCloseTo(8, 1);
  });

  it("is equal on both sides of an overlay sidebar, which draws no line", async () => {
    usePanelStore.getState().showMobileAgentList();
    const container = await mountSidebar({
      viewport: { width: 466, height: 678 },
      intent: { ...INTENT, leadingWantedDocked: false, activeOverlay: "leading" },
    });

    const insets = selectedRowInsets(container);
    expect(insets.hasLine).toBe(false);
    expect(insets.left).toBeCloseTo(8, 1);
    expect(insets.right).toBeCloseTo(8, 1);
  });
});
