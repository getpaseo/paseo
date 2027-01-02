import type { AppDiagnosticClientRuntime } from "./client-runtime";

export type { AppDiagnosticClientRuntime } from "./client-runtime";

export function resolveAppDiagnosticClientRuntime(): AppDiagnosticClientRuntime {
  return {
    isDesktopApp: true,
    collectDesktopSections: null,
  };
}
