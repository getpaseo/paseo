import { describe, expect, test } from "vitest";
import { formatAppDiagnosticHeader } from "./app-diagnostic-report";
import { resolveAppDiagnosticClientRuntime } from "./client-runtime";
import { resolveAppDiagnosticClientRuntime as resolveGpuiDiagnosticClientRuntime } from "./client-runtime.gpui";

describe("diagnostic client runtime seam", () => {
  test("reports Desktop app: true on GPUI without exposing Electron IPC collectors", () => {
    const runtime = resolveGpuiDiagnosticClientRuntime();

    expect(runtime.isDesktopApp).toBe(true);
    expect(runtime.collectDesktopSections).toBeNull();
    expect(
      formatAppDiagnosticHeader({
        appVersion: "0.23.3",
        platform: "macos",
        isDesktopApp: runtime.isDesktopApp,
        hostCount: 1,
      }),
    ).toContain("Desktop app: true");
  });

  test("keeps non-Electron web/native runtimes at Desktop app: false with no IPC collector", () => {
    const runtime = resolveAppDiagnosticClientRuntime();

    expect(runtime.isDesktopApp).toBe(false);
    expect(runtime.collectDesktopSections).toBeNull();
  });
});
