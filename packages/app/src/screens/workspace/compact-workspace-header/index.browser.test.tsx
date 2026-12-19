import React, { act, useCallback, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { WindowLayoutContext } from "@/window-layout/context";
import { WindowLayoutActionsHost } from "@/window-layout";
import { usePanelStore } from "@/stores/panel-store";
import { CompactWorkspaceHeader, WorkspaceWindowActions } from ".";
import { i18n } from "@/i18n/i18next";
import type { WindowLayout } from "@/window-layout";
void i18n;
const WORKSPACE_MENU = <button type="button">Workspace menu</button>;

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
const initialPanel = usePanelStore.getState();
afterEach(async () => {
  await act(async () => root.render(null));
  usePanelStore.setState(initialPanel, true);
});
const geometry: WindowLayout = {
  bounds: { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight },
  verticalBarEdge: "trailing",
  verticalBar: { x: 20, y: 20, width: 44, height: 400 },
  divisions: [],
};

it("updates compact header actions on panel changes without rendering the workspace owner", async () => {
  let ownerRenders = 0;
  function WorkspaceOwner({ focused = true, compact = true }) {
    ownerRenders++;
    const renderWindowActions = useCallback(
      (actions: ReactNode) => (
        <WorkspaceWindowActions isFocused={focused} isCompact={compact}>
          {actions}
        </WorkspaceWindowActions>
      ),
      [focused, compact],
    );
    return (
      <CompactWorkspaceHeader
        headerVariant="full"
        isLoading={false}
        title="Workspace"
        subtitle="Project"
        explorerAction={null}
        inDesktopTitlebar={false}
        hostNotice={null}
        tabSwitcher={null}
        menu={WORKSPACE_MENU}
        renderWindowActions={renderWindowActions}
      />
    );
  }
  async function renderWorkspace(focused = true, compact = true) {
    await act(async () =>
      root.render(
        <PortalProvider>
          <WindowLayoutContext.Provider value={geometry}>
            <WindowLayoutActionsHost />
            <WorkspaceOwner focused={focused} compact={compact} />
          </WindowLayoutContext.Provider>
        </PortalProvider>,
      ),
    );
  }
  async function showPanel(target: "agent" | "agent-list" | "file-explorer") {
    await act(async () =>
      usePanelStore.setState((state) => ({
        mobilePanel: { ...state.mobilePanel, target, revision: state.mobilePanel.revision + 1 },
      })),
    );
  }
  const menu = page.getByRole("button", {
    name: "Workspace menu",
    exact: true,
    includeHidden: true,
  });
  await showPanel("agent");
  await renderWorkspace();
  await expect.element(menu).toBeVisible();
  const rendersBeforePanelChanges = ownerRenders;
  await showPanel("agent-list");
  await expect.element(menu).not.toBeVisible();
  await showPanel("agent");
  await expect.element(menu).toBeVisible();
  await showPanel("file-explorer");
  await expect.element(menu).not.toBeVisible();
  expect(ownerRenders).toBe(rendersBeforePanelChanges);
  await renderWorkspace(true, false);
  await expect.element(menu).toBeVisible();
  await renderWorkspace(false, false);
  await expect.element(menu).not.toBeVisible();
});

const TAB_SWITCHER = <button type="button">Switch tabs</button>;
const HOST_NOTICE = <button type="button">Host notice</button>;
const EXPLORER = <button type="button">Explorer</button>;
const SUBTITLE = <span data-testid="slot-subtitle">Project</span>;
const renderNoWindowActions = () => null;

it("draws the title, subtitle and action slots, and only the title area while loading", async () => {
  async function renderHeader(isLoading: boolean) {
    await act(async () =>
      root.render(
        <PortalProvider>
          <CompactWorkspaceHeader
            headerVariant="compact"
            isLoading={isLoading}
            title="Fix login"
            subtitle={SUBTITLE}
            inDesktopTitlebar={false}
            hostNotice={HOST_NOTICE}
            tabSwitcher={TAB_SWITCHER}
            menu={WORKSPACE_MENU}
            explorerAction={EXPLORER}
            renderWindowActions={renderNoWindowActions}
          />
        </PortalProvider>,
      ),
    );
  }
  const title = page.getByTestId("workspace-header-title");
  const subtitle = page.getByTestId("slot-subtitle");
  const actions = () =>
    ["Host notice", "Switch tabs", "Workspace menu", "Explorer"].map((name) =>
      page.getByRole("button", { name, exact: true }),
    );

  await renderHeader(false);
  await expect.element(title).toHaveTextContent("Fix login");
  await expect.element(subtitle).toBeVisible();
  for (const action of actions()) await expect.element(action).toBeVisible();

  await renderHeader(true);
  await expect.element(title).not.toBeInTheDocument();
  await expect.element(subtitle).not.toBeInTheDocument();
  for (const action of actions()) await expect.element(action).toBeVisible();
});
