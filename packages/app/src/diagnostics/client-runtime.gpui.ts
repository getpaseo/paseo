import type { DesktopDiagnosticCollectionResult } from "./desktop-diagnostic-report";

export interface AppDiagnosticClientRuntime {
  isDesktopApp: boolean;
  collectDesktopSections: (() => Promise<DesktopDiagnosticCollectionResult>) | null;
}

export function resolveAppDiagnosticClientRuntime(): AppDiagnosticClientRuntime {
  return {
    isDesktopApp: true,
    collectDesktopSections: null,
  };
}
