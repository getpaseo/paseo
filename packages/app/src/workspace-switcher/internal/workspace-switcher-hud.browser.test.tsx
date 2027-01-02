import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { WorkspaceSwitcherHud } from "./workspace-switcher-hud";
import { workspaceSwitcherSession } from "./runtime";
import type { SwitcherWorkspaceCandidate } from "./candidates";

function makeCandidate(id: string, title: string): SwitcherWorkspaceCandidate {
  return {
    kind: "workspace",
    serverId: "srv-local",
    workspaceId: id,
    workspaceKey: `srv-local:${id}`,
    name: title,
    title,
    project: { viewKey: "srv-local:proj-1", name: "Paseo", id: "proj-1", repoRoot: "/tmp/paseo" },
    currentBranch: `feat/${id}`,
    prHint: null,
    changeRequestNumber: null,
    activityAt: new Date("2026-12-06T00:00:00.000Z"),
    background: false,
    archivingAt: null,
  };
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

describe("WorkspaceSwitcherHud focus and ARIA composite-widget behavior", () => {
  let opener: HTMLButtonElement;
  let queryClient: QueryClient;

  beforeEach(() => {
    opener = document.createElement("button");
    opener.textContent = "Opener";
    document.body.append(opener);
    opener.focus();
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider>
          <WorkspaceSwitcherHud />
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    );
  });

  afterEach(() => {
    act(() => {
      workspaceSwitcherSession.cancel();
    });
    cleanup();
    queryClient.clear();
    opener.remove();
  });

  it("keeps DOM focus silently on the HUD container, marks rows tabIndex=-1, and tracks aria-activedescendant across steps", async () => {
    const candidates = [
      makeCandidate("ws-1", "Workspace One"),
      makeCandidate("ws-2", "Workspace Two"),
      makeCandidate("ws-3", "Workspace Three"),
    ];

    act(() => {
      workspaceSwitcherSession.openSticky({
        current: { serverId: "srv-local", workspaceId: "ws-1" },
        getItems: () => candidates,
      });
    });
    await nextFrame();
    await nextFrame();

    const hud = document.querySelector<HTMLElement>('[data-testid="workspace-switcher-hud"]');
    const backdrop = document.querySelector<HTMLElement>(
      '[data-testid="workspace-switcher-backdrop"]',
    );
    const row0 = document.querySelector<HTMLElement>(
      '[data-testid="workspace-switcher-row-srv-local:ws-1"]',
    );
    const row1 = document.querySelector<HTMLElement>(
      '[data-testid="workspace-switcher-row-srv-local:ws-2"]',
    );
    const row2 = document.querySelector<HTMLElement>(
      '[data-testid="workspace-switcher-row-srv-local:ws-3"]',
    );

    expect(hud).toBeTruthy();
    expect(backdrop).toBeTruthy();
    expect(backdrop?.getAttribute("tabindex")).toBe("-1");
    expect(row0).toBeTruthy();
    expect(row1).toBeTruthy();
    expect(row2).toBeTruthy();

    expect(hud?.getAttribute("tabindex")).toBe("-1");
    expect(row0?.getAttribute("tabindex")).toBe("-1");
    expect(row1?.getAttribute("tabindex")).toBe("-1");
    expect(row2?.getAttribute("tabindex")).toBe("-1");

    expect(document.activeElement).toBe(hud);
    expect(row1?.getAttribute("aria-selected")).toBe("true");
    expect(row1?.id).toBeTruthy();
    expect(hud?.getAttribute("aria-activedescendant")).toBe(row1?.id);

    act(() => {
      workspaceSwitcherSession.step(1);
    });
    await nextFrame();

    expect(document.activeElement).toBe(hud);
    expect(row2?.getAttribute("aria-selected")).toBe("true");
    expect(row2?.id).toBeTruthy();
    expect(hud?.getAttribute("aria-activedescendant")).toBe(row2?.id);
    expect(row0?.getAttribute("aria-selected")).toBe("false");
  });

  it("shows a workspace with no project without a project icon or name", async () => {
    const scratch = { ...makeCandidate("ws-scratch", "Scratch notes"), project: null };
    act(() => {
      workspaceSwitcherSession.openSticky({
        current: { serverId: "srv-local", workspaceId: "ws-1" },
        getItems: () => [makeCandidate("ws-1", "Workspace One"), scratch],
      });
    });
    await nextFrame();
    await nextFrame();

    const row = document.querySelector<HTMLElement>(
      '[data-testid="workspace-switcher-row-srv-local:ws-scratch"]',
    );
    expect(row?.querySelector('[data-testid="workspace-switcher-no-project-icon"]')).toBeTruthy();
    expect(row?.textContent).not.toContain("Paseo");
    // The branch leads the meta line, with no separator before it.
    expect(row?.textContent).toContain("Scratch notesfeat/ws-scratch");
  });
});
