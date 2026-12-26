import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CompactWorkspaceHeader } from ".";
import { i18n } from "@/i18n/i18next";
void i18n;
const WORKSPACE_MENU = <button type="button">Workspace menu</button>;

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
afterEach(async () => {
  await act(async () => root.render(null));
});
const TAB_SWITCHER = <button type="button">Switch tabs</button>;
const HOST_NOTICE = <button type="button">Host notice</button>;
const EXPLORER = <button type="button">Explorer</button>;
const SUBTITLE = <span data-testid="slot-subtitle">Project</span>;

it("draws the title, subtitle and action slots, and only the title area while loading", async () => {
  async function renderHeader(isLoading: boolean) {
    await act(async () =>
      root.render(
        <PortalProvider>
          <CompactWorkspaceHeader
            headerVariant="compact"
            isFocused
            isLoading={isLoading}
            title="Fix login"
            subtitle={SUBTITLE}
            inDesktopTitlebar={false}
            hostNotice={HOST_NOTICE}
            tabSwitcherTrigger={TAB_SWITCHER}
            tabSwitcherOverflowItem={null}
            mobileMenu={WORKSPACE_MENU}
            desktopMenu={WORKSPACE_MENU}
            explorerAction={EXPLORER}
            explorerOverflowItem={null}
          />
        </PortalProvider>,
      ),
    );
  }
  const title = page.getByTestId("workspace-header-title");
  const subtitle = page.getByTestId("slot-subtitle");
  const actions = () =>
    ["Host notice", "Switch tabs", "Explorer", "Workspace menu"].map((name) =>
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
