import AsyncStorage from "@react-native-async-storage/async-storage";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { defaultHostAppearance } from "@/hosts/appearance";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { HostProfile } from "@/types/host-connection";
import { catalogFixture } from "../catalog-fixture";
import { pluginExecutionApprovals } from "../execution-approval";
import { pluginRegistry } from "../registry";
import { SidebarViewPicker } from "./picker";
import { defaultSidebarViewSelectionStore } from "./selection";

const remote = { serverId: "srv_tS3cJiXcm_L9", label: "9800x3d" };
const local = { serverId: "srv_z_local", label: "MacBook Pro" };
const runtime = getHostRuntimeStore() as unknown as {
  setHostsAndSync(hosts: HostProfile[]): void;
};

function installGroups(serverId: string) {
  pluginExecutionApprovals.setDecision(serverId, "project-groups", "approved");
  pluginRegistry.installCatalog(
    serverId,
    [
      catalogFixture({
        id: "project-groups",
        requirements: { paseo: ">=0.8.0" },
        clientBundle: `(function() {
          return { default: function(client) {
            return client.addSidebarView({
              id: "groups",
              title: "Project Groups",
              Component: () => null,
            });
          }};
        })`,
      }),
    ],
    { audio: { play: async () => 0 } },
  );
}

const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const client = new QueryClient();

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  runtime.setHostsAndSync(
    [remote, local].map(({ serverId, label }) => ({
      serverId,
      label,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    })),
  );
  document.body.appendChild(container);
  root = createRoot(container);
});

async function renderPicker(selection: string) {
  await defaultSidebarViewSelectionStore.setSelection(selection);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <CoreRegistriesProvider>
          <SidebarViewPicker />
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    );
  });
}

afterEach(async () => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.unstubAllGlobals();
  runtime.setHostsAndSync([]);
  for (const { serverId } of [remote, local]) {
    pluginRegistry.removeHost(serverId);
    pluginExecutionApprovals.clearHost(serverId);
  }
  await defaultSidebarViewSelectionStore.setSelection("default");
});

it("shows the plain title for a single installation", async () => {
  installGroups(remote.serverId);
  await renderPicker("project-groups/groups");
  await expect
    .element(page.getByRole("button", { name: "View: Project Groups", exact: true }))
    .toBeVisible();
});

it("shows Default view with no installed views and warns only for a missing selection", async () => {
  const defaultView = page.getByRole("button", { name: "View: Default view", exact: true });
  const unavailable = "The selected view is unavailable or disabled. Showing Default view.";
  await renderPicker("default");
  await expect.element(page.getByText("Sidebar view", { exact: true })).toBeVisible();
  await expect.element(defaultView).toBeVisible();
  expect(container.textContent).not.toContain(unavailable);

  await act(() => defaultSidebarViewSelectionStore.setSelection("srv_b/project-groups/groups"));
  await expect.element(defaultView).toBeVisible();
  await expect.element(page.getByText(unavailable, { exact: true })).toBeVisible();
});

it("shows both installations local first, resolves legacy choices and persists the selected host", async () => {
  vi.stubGlobal("paseoDesktop", {
    invoke: async () => ({ serverId: local.serverId, status: "running" }),
  });
  installGroups(remote.serverId);
  installGroups(local.serverId);
  await renderPicker("project-groups/groups");

  const localLabel = "Project Groups (MacBook Pro)";
  const remoteLabel = "Project Groups (9800x3d)";
  const trigger = page.getByRole("button");
  await expect.poll(() => trigger.element().getAttribute("aria-label")).toBe(`View: ${localLabel}`);
  expect(document.body.textContent).not.toContain("unavailable");
  expect(await AsyncStorage.getItem("sidebar.view")).toBe("project-groups/groups");

  await act(() => trigger.click());
  const option = page.getByRole("menuitem", { name: remoteLabel });
  await expect.element(option).toBeVisible();
  expect(
    Array.from(document.querySelectorAll('[role="menuitem"]'), (item) => item.textContent),
  ).toEqual(["Default view", localLabel, remoteLabel]);
  await act(() => option.click());
  await expect.element(page.getByRole("button", { name: `View: ${remoteLabel}` })).toBeVisible();
  expect(await AsyncStorage.getItem("sidebar.view")).toBe(
    `${remote.serverId}/project-groups/groups`,
  );
});
