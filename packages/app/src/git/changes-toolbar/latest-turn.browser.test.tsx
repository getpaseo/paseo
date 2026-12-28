import React from "react";
import { PortalProvider } from "@gorhom/portal";
import { cleanup, render, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { i18n } from "@/i18n/i18next";
import { SidebarSurfaceProvider } from "@/components/sidebar-surface";
import { LatestTurnToolbar } from "./changes-toolbar";
import { ViewMenu } from "./view-menu";

const onSelect = vi.fn();
const onSelectMode = vi.fn();
const latestTurn = { active: true, onSelect };
const working = { mode: "all" as const, onSelectMode, latestTurn: { active: false, onSelect } };

afterEach(cleanup);
it("opens the latest turn from Changes and returns to an ordinary working comparison", async () => {
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  const menu = (active: boolean) => (
    <ActionRegistryProvider actions={actions} scopes={scopes}>
      <I18nextProvider i18n={i18n}>
        <PortalProvider>
          <SidebarSurfaceProvider surface="surface0">
            {active ? (
              <LatestTurnToolbar
                compact={false}
                mode="all"
                onSelectMode={onSelectMode}
                latestTurn={latestTurn}
              />
            ) : (
              <ViewMenu comparison={working} />
            )}
          </SidebarSurfaceProvider>
        </PortalProvider>
      </I18nextProvider>
    </ActionRegistryProvider>
  );
  const tree = render(menu(false));
  await userEvent.click(tree.getByTestId("changes-diff-status-trigger"));
  await userEvent.click(await tree.findByTestId("changes-diff-mode-latest-turn"));
  await waitFor(() => expect(onSelect).toHaveBeenCalledOnce());
  tree.rerender(menu(true));
  const trigger = tree.getByTestId("changes-diff-status-trigger");
  expect(trigger.textContent).toContain(i18n.t("workspace.git.diff.latestTurn"));
  await userEvent.click(trigger);
  const uncommitted = await tree.findByTestId("changes-diff-mode-uncommitted");
  await userEvent.click(uncommitted);
  await waitFor(() => expect(onSelectMode).toHaveBeenCalledWith("uncommitted"));
});
