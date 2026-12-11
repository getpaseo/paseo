import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { createWorkspaceLinkSelection } from "./workspace-navigation-model";
import { WorkspaceRegistrationSheet } from "./workspace-registration-sheet";

function noop() {}

it("removes link A's registration sheet when link B opens an existing workspace", async () => {
  await page.viewport(1280, 800);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const first = { serverId: "srv_test", path: "/unregistered/checkout" };
  const second = { serverId: "srv_test", path: "/existing/checkout" };
  const selection = createWorkspaceLinkSelection((target) => {
    root.render(
      <CoreRegistriesProvider>
        {target?.path === first.path ? (
          <WorkspaceRegistrationSheet target={target} onCancel={noop} onConfirm={noop} />
        ) : (
          <main>{target?.path}</main>
        )}
      </CoreRegistriesProvider>,
    );
  });
  try {
    await act(async () => selection.accept(first));
    await expect.element(page.getByText(first.path, { exact: true })).toBeVisible();
    await expect.element(page.getByText(first.serverId, { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Add project" })).toBeVisible();

    await act(async () => selection.accept(second));

    await expect.element(page.getByText(second.path, { exact: true })).toBeVisible();
    await expect.element(page.getByTestId("workspace-link-registration")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Add project" })).not.toBeInTheDocument();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
