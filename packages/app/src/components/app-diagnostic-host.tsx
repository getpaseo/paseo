import { AppDiagnosticSheet } from "@/components/app-diagnostic-sheet";
import { resolveAppDiagnosticClientRuntime } from "@/diagnostics/client-runtime";
import { useAppDiagnosticStore } from "@/diagnostics/store";
import { resolveAppVersion } from "@/utils/app-version";

export function AppDiagnosticHost() {
  const visible = useAppDiagnosticStore((state) => state.visible);
  const close = useAppDiagnosticStore((state) => state.close);
  const { isDesktopApp, collectDesktopSections } = resolveAppDiagnosticClientRuntime();

  return (
    <AppDiagnosticSheet
      visible={visible}
      onClose={close}
      appVersion={resolveAppVersion()}
      isDesktopApp={isDesktopApp}
      collectDesktopSections={collectDesktopSections}
    />
  );
}
