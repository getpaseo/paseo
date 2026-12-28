import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { type ActionRegistry, useActionRegistry } from "@/actions";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import type { GitAction, GitActions } from "@/git/policy";
import { useGitCommandHandlers } from "@/git/use-command-handlers";
import { i18n } from "@/i18n/i18next";
import { createMemoryRouteLocationStore, RouteLocationProvider } from "@/navigation/route-location";

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 1024, height: 768 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  vi.stubGlobal("React", React);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

function fetchAction(ran: string[], unavailableMessage?: string): GitAction {
  return {
    id: "fetch",
    commandId: "paseo.git.fetch",
    label: "Fetch",
    pendingLabel: "Fetching...",
    successLabel: "Fetched",
    disabled: false,
    status: "idle",
    unavailableMessage,
    startsGroup: false,
    handler: () => ran.push("fetch"),
  };
}

/** The policy lists every action in `secondary`, including the one it promotes. */
function listing(action: GitAction): GitActions {
  return { primary: action, secondary: [action], menu: [] };
}

/** Attaches the handlers for one workspace and returns the registry a shortcut would use. */
function attach(input: {
  gitActions: GitActions;
  routeWorkspaceId: string;
  workspaceId: string;
}): ActionRegistry {
  const route = createMemoryRouteLocationStore(`/h/host/workspace/${input.routeWorkspaceId}`);
  let registry: ActionRegistry | null = null;

  function Workspace() {
    registry = useActionRegistry();
    useGitCommandHandlers(input.gitActions, {
      serverId: "host",
      workspaceId: input.workspaceId,
    });
    return null;
  }

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <I18nextProvider i18n={i18n}>
        <SafeAreaProvider initialMetrics={SAFE_AREA}>
          <RouteLocationProvider store={route}>
            <CoreRegistriesProvider>
              <ToastProvider>
                <Workspace />
              </ToastProvider>
            </CoreRegistriesProvider>
          </RouteLocationProvider>
        </SafeAreaProvider>
      </I18nextProvider>,
    );
  });
  if (!registry) throw new Error("The workspace did not mount");
  return registry;
}

describe("Git command handlers", () => {
  it("runs the listed action for its id and leaves unlisted ids alone", () => {
    const ran: string[] = [];
    const registry = attach({
      gitActions: listing(fetchAction(ran)),
      routeWorkspaceId: "one",
      workspaceId: "one",
    });

    expect(registry.dispatch("paseo.git.fetch")).toBe(true);
    // A shortcut asks this before it takes the first key of a chord.
    expect(registry.canDispatch("paseo.git.sync")).toBe(false);
    expect(registry.dispatch("paseo.git.sync")).toBe(false);
    expect(ran).toEqual(["fetch"]);
  });

  it("does not run on the workspace the user just left", () => {
    const ran: string[] = [];
    const registry = attach({
      gitActions: listing(fetchAction(ran)),
      routeWorkspaceId: "two",
      workspaceId: "one",
    });

    expect(registry.dispatch("paseo.git.fetch")).toBe(false);
    expect(ran).toEqual([]);
  });

  it("says why an action cannot run instead of running it", async () => {
    const ran: string[] = [];
    const registry = attach({
      gitActions: listing(fetchAction(ran, "No remote configured for this branch.")),
      routeWorkspaceId: "one",
      workspaceId: "one",
    });

    act(() => {
      registry.dispatch("paseo.git.fetch");
    });

    await expect.element(page.getByText("No remote configured for this branch.")).toBeVisible();
    expect(ran).toEqual([]);
  });
});
