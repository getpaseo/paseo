// @vitest-environment jsdom

import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AppDiagnosticSheet } from "./app-diagnostic-sheet";

vi.mock("@/components/adaptive-modal-sheet", () => ({
  AdaptiveModalSheet: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SheetHeaderIconButton: () => null,
}));

vi.mock("@/components/ui/scrollable-code-surface", () => ({
  ScrollableCodeSurface: ({ children }: { children: React.ReactNode }) => (
    <pre data-testid="diagnostic-output">{children}</pre>
  ),
  SurfaceCard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const EMPTY_HOSTS: never[] = [];
const TOAST_STUB = { copied: vi.fn(), error: vi.fn() };
const HOST_RUNTIME_STORE_STUB = { getSnapshot: () => null };

vi.mock("@/contexts/toast-context", () => ({
  useToast: () => TOAST_STUB,
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => EMPTY_HOSTS,
  getHostRuntimeStore: () => HOST_RUNTIME_STORE_STUB,
}));

const NOOP = () => {};

afterEach(cleanup);

describe("AppDiagnosticSheet", () => {
  test("reports Desktop app: true without invoking Electron IPC collectors when collectDesktopSections is null", async () => {
    const windowWithBridge = window as Window & {
      paseoDesktop?: { invoke: (...args: unknown[]) => unknown };
    };
    const previousBridge = windowWithBridge.paseoDesktop;
    const invoke = vi.fn();
    windowWithBridge.paseoDesktop = { invoke };

    try {
      const { getByTestId } = render(
        <AppDiagnosticSheet
          visible={true}
          onClose={NOOP}
          appVersion="0.23.3"
          isDesktopApp={true}
          collectDesktopSections={null}
        />,
      );

      await waitFor(() => {
        expect(getByTestId("diagnostic-output").textContent).toContain("Desktop app: true");
      });
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      windowWithBridge.paseoDesktop = previousBridge;
    }
  });

  test("invokes collectDesktopSections when desktop IPC diagnostics are provided", async () => {
    const collectDesktopSections = vi.fn(async () => ({
      status: "done" as const,
      sections: ["Desktop\n  Daemon status: running"],
    }));

    const { getByTestId } = render(
      <AppDiagnosticSheet
        visible={true}
        onClose={NOOP}
        appVersion="0.23.3"
        isDesktopApp={true}
        collectDesktopSections={collectDesktopSections}
      />,
    );

    await waitFor(() => {
      const text = getByTestId("diagnostic-output").textContent ?? "";
      expect(text).toContain("Desktop app: true");
      expect(text).toContain("Daemon status: running");
    });
    expect(collectDesktopSections).toHaveBeenCalledTimes(1);
  });
});
