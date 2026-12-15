// @vitest-environment jsdom

import { i18n } from "@/i18n/i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { useWorkspaceTerminals } from "./use-workspace-terminals";

void i18n;
const noop = () => {};

function renderWorkspaceTerminals() {
  const queryClient = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const input = {
    client: null,
    isConnected: false,
    isRouteFocused: true,
    normalizedServerId: "server",
    normalizedWorkspaceId: "workspace",
    workspaceDirectory: null,
    workspaceScripts: [],
    hasHydratedWorkspaces: false,
    isMissingWorkspaceDirectory: false,
    onTerminalCreated: noop,
    onScriptTerminalSelected: noop,
    onWorkspacePathUnavailable: noop,
    onTerminalCreateQueued: noop,
    onTerminalCreateFailed: noop,
  };
  return renderHook(
    ({ workspaceId, cwd }: { workspaceId: string; cwd: string | null }) =>
      useWorkspaceTerminals({
        ...input,
        normalizedWorkspaceId: workspaceId,
        workspaceDirectory: cwd,
      }),
    { wrapper, initialProps: { workspaceId: "A", cwd: null as string | null } },
  );
}

describe("useWorkspaceTerminals", () => {
  it("drops queued launches and pending script terminals on departure, even on return", () => {
    const { result, rerender } = renderWorkspaceTerminals();
    const origin = result.current;
    act(() => {
      origin.createTerminal({ destination: { kind: "open" } });
      origin.handleScriptTerminalStarted("script");
    });
    expect(result.current.pendingCreateInput).toBeTruthy();
    rerender({ workspaceId: "B", cwd: "/repo" });
    expect(result.current.pendingCreateInput).toBeNull();
    rerender({ workspaceId: "A", cwd: null });
    act(() => origin.handleScriptTerminalStarted("late"));
    expect(result.current.knownTerminalIds).not.toContain("late");
    expect(result.current.pendingCreateInput).toBeNull();
  });

  it("drops a launch bound to a different directory", () => {
    const { result, rerender } = renderWorkspaceTerminals();
    rerender({ workspaceId: "A", cwd: "/repo" });
    act(() => {
      result.current.createTerminal({ destination: { kind: "open" } });
    });
    expect(result.current.pendingCreateInput).toBeTruthy();
    rerender({ workspaceId: "A", cwd: "/moved" });
    expect(result.current.pendingCreateInput).toBeNull();
  });

  // Every workspace header and pane takes createTerminal through its menus, so a
  // new function on an unrelated render re-renders every pane.
  it("keeps createTerminal stable when the workspace screen re-renders", () => {
    const { result, rerender } = renderWorkspaceTerminals();
    const firstCreateTerminal = result.current.createTerminal;

    rerender({ workspaceId: "A", cwd: null });

    expect(result.current.createTerminal).toBe(firstCreateTerminal);
  });
});
