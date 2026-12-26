import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { within } from "@testing-library/dom";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n as testI18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { WindowLayoutProvider } from "@/window-layout";
import type { PendingCreation } from "@/workspace/screen-model";
import { TerminalPane } from "./terminal-pane";

void testI18n;
const NOOP = () => {};
const METRICS = {
  frame: { x: 0, y: 0, width: 800, height: 600 },
  insets: { top: 0, left: 0, right: 0, bottom: 0 },
};

beforeEach(() => vi.stubGlobal("React", React));
const mounted: { root: Root; container: HTMLDivElement }[] = [];
afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe("TerminalPane start failure transition", () => {
  it("transitions from starting surface to inline failure with Retry and back on retry", () => {
    const onRetry = vi.fn();
    const container = document.createElement("div");
    container.style.cssText = "width:800px;height:600px";
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient();
    const render = (pendingCreation: PendingCreation | null) =>
      act(() =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <SafeAreaProvider initialMetrics={METRICS}>
              <WindowLayoutProvider>
                <MobilePanelsProvider>
                  <KeyboardShiftProvider>
                    <ToastProvider>
                      <TerminalPane
                        serverId="srv-test"
                        workspaceId="ws-test"
                        cwd="/tmp/repo"
                        terminalId="trm_0123456789abcdef"
                        pendingCreation={pendingCreation}
                        onRetryPendingCreation={onRetry}
                        isWorkspaceFocused
                        isPaneFocused
                        onOpenFileExplorer={NOOP}
                        onOpenPath={NOOP}
                      />
                    </ToastProvider>
                  </KeyboardShiftProvider>
                </MobilePanelsProvider>
              </WindowLayoutProvider>
            </SafeAreaProvider>
          </QueryClientProvider>,
        ),
      );
    mounted.push({ root, container });
    const view = within(container);

    render({
      terminalId: "trm_0123456789abcdef",
      label: "Broken Shell",
      phase: "creating",
      isCancelled: false,
    });
    expect(view.queryByTestId("terminal-surface")).not.toBeNull();
    expect(view.queryByTestId("terminal-start-failed")).toBeNull();

    render({
      terminalId: "trm_0123456789abcdef",
      label: "Broken Shell",
      phase: "failed",
      failure: { kind: "failed", reason: "spawn /nonexistent ENOENT" },
    });
    expect(view.queryByTestId("terminal-surface")).toBeNull();
    expect(view.queryByTestId("terminal-attach-loading")).toBeNull();
    expect(view.getByTestId("terminal-start-failed").textContent).toContain(
      "Terminal failed to start",
    );
    expect(view.getByTestId("terminal-start-failed").textContent).toContain(
      "spawn /nonexistent ENOENT",
    );

    act(() => view.getByRole("button", { name: "Retry" }).click());
    expect(onRetry).toHaveBeenCalledTimes(1);

    render({
      terminalId: "trm_0123456789abcdef",
      label: "Broken Shell",
      phase: "failed",
      failure: { kind: "directoryUnavailable" },
    });
    expect(view.getByTestId("terminal-start-failed").textContent).toContain(
      "Workspace directory not found.",
    );

    render({ terminalId: "trm_0123456789abcdef", label: "Broken Shell", phase: "waiting" });
    expect(view.queryByTestId("terminal-start-failed")).toBeNull();
    expect(view.queryByTestId("terminal-surface")).not.toBeNull();
  });
});
