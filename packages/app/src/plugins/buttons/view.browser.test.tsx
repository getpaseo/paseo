import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { pluginExecutionApprovals } from "../execution-approval";
import { pluginRegistry } from "../registry";
import { pluginButtonStore } from "./store";
import { PluginComposerPills } from "./view";

const toast = { show: vi.fn(), copied: vi.fn(), error: vi.fn() };
const host = "composer-pill-host";
const pluginId = "composer-pill-probe";
const left = { position: "absolute", left: 100, top: 600 } as const;
const right = { position: "absolute", left: 700, top: 600 } as const;

beforeEach(() => vi.stubGlobal("React", React));

afterEach(() => {
  cleanup();
  pluginRegistry.removeHost(host);
  pluginExecutionApprovals.clearHost(host);
});

it("opens only the pressed composer pill when the same agent has two views", async () => {
  pluginExecutionApprovals.setDecision(host, pluginId, "approved");
  pluginRegistry.installCatalog(
    host,
    [
      {
        id: pluginId,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: "(function() { return { default() { return () => {}; } }; })",
      },
    ],
    { audio: { play: async () => 0 } },
  );
  const plugin = pluginRegistry.getSnapshot().find((entry) => entry.id === pluginId);
  if (!plugin) throw new Error("Failed to install test plugin");
  const registration = pluginButtonStore.addComposerPill(plugin, {
    id: "steps",
    workspaceId: "workspace",
    agentId: "agent",
    button: {
      title: "Agent steps",
      icon: "Scan",
      behavior: { kind: "popover", Content: () => <div data-testid="steps">Steps</div> },
    },
  });
  const view = (
    <PluginComposerPills serverId={host} workspaceId="workspace" agentId="agent" compact={false} />
  );
  render(
    <CoreRegistriesProvider>
      <ToastApiProvider api={toast}>
        <div style={left}>{view}</div>
        <div style={right}>{view}</div>
      </ToastApiProvider>
    </CoreRegistriesProvider>,
  );
  const pills = screen.getAllByRole("button", { name: "Agent steps" });
  const expanded = () => pills.map((pill) => pill.getAttribute("aria-expanded"));

  const expectPopoverAbove = async (pill: HTMLElement) => {
    const anchor = pill.getBoundingClientRect();
    await expect.element(page.getByTestId("steps")).toBeVisible();
    await waitFor(() => {
      const panel = screen.getByTestId("steps").getBoundingClientRect();
      expect(panel.bottom).toBeLessThanOrEqual(anchor.top);
      expect(panel.left).toBeGreaterThanOrEqual(anchor.left);
      expect(panel.left).toBeLessThan(anchor.right);
    });
  };

  await page.getByRole("button", { name: "Agent steps" }).first().click();
  expect(expanded()).toEqual(["true", "false"]);
  await expectPopoverAbove(pills[0]);

  fireEvent.click(pills[1]);
  expect(expanded()).toEqual(["false", "true"]);
  await expectPopoverAbove(pills[1]);
  act(() => registration.update({ disabled: true }));
  await expect.element(page.getByTestId("steps")).not.toBeInTheDocument();
  act(() => registration.remove());
});
