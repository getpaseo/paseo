import { isElectronRuntime } from "@/desktop/host";
import {
  collectDesktopDiagnosticSections,
  type DesktopDiagnosticCollectionResult,
} from "./desktop-diagnostic-report";

export interface AppDiagnosticClientRuntime {
  isDesktopApp: boolean;
  collectDesktopSections: (() => Promise<DesktopDiagnosticCollectionResult>) | null;
}

export function resolveAppDiagnosticClientRuntime(): AppDiagnosticClientRuntime {
  const electron = isElectronRuntime();
  return {
    isDesktopApp: electron,
    collectDesktopSections: electron ? collectDesktopDiagnosticSections : null,
  };
}
