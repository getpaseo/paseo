// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { useWorkspaceTerminals } from "./use-workspace-terminals";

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
  return renderHook(() => useWorkspaceTerminals(input), { wrapper });
}

describe("useWorkspaceTerminals", () => {
  // Every workspace header and pane takes createTerminal through its menus, so a
  // new function on an unrelated render re-renders every pane.
  it("keeps createTerminal stable when the workspace screen re-renders", () => {
    const { result, rerender } = renderWorkspaceTerminals();
    const firstCreateTerminal = result.current.createTerminal;

    rerender();

    expect(result.current.createTerminal).toBe(firstCreateTerminal);
  });
});
