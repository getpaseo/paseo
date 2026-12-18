import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { RenderErrorBoundary } from "@/components/render-error-boundary";
import { RenderErrorFallback } from "@/components/render-error-fallback";
import { Button } from "@/components/ui/button";
import { useIsCompactFormFactor } from "@/constants/layout";
import { returnFromSettings } from "@/navigation/settings-navigation";
import { useSettingsContentPresented } from "@/navigation/settings-presentation";
import { createLazyPanel } from "@/panels/lazy-panel";
import { PanelLoading } from "@/panels/panel-loading";
import { useHosts } from "@/runtime/host-runtime";
import type { SettingsScreenProps } from "@/screens/settings-screen";

// SettingsScreen pulls in all settings sections and project/host pages, so load it on first
// visit to any settings route instead of shipping it in the initial entry bundle.
const LazySettingsBody = createLazyPanel<SettingsScreenProps>(
  async () => (await import("@/screens/settings-screen")).default,
  <PanelLoading testID="settings-screen-loading" />,
);

function logSettingsRenderError(error: unknown, componentStack: string | null | undefined): void {
  console.error("[Settings] Render failed", error, componentStack);
}

function renderSettingsError(error: string, retry: () => void) {
  return <SettingsRenderError error={error} onRetry={retry} />;
}

function SettingsRenderError({ error, onRetry }: { error: string; onRetry: () => void }) {
  const { t } = useTranslation();
  const isCompactLayout = useIsCompactFormFactor();
  const canOpenSidebar = useHosts().length > 0;
  const handleBack = useCallback(() => {
    // Exit Settings rather than navigating to a Settings parent that needs the same failed chunk.
    returnFromSettings({ kind: "root" }, { canOpenSidebar: isCompactLayout && canOpenSidebar });
  }, [canOpenSidebar, isCompactLayout]);
  return (
    <RenderErrorFallback
      title={t("settings.loadFailed")}
      error={error}
      onRetry={onRetry}
      style={styles.renderError}
      testID="settings-render-error"
      retryTestID="settings-render-error-retry"
    >
      <Button variant="ghost" size="sm" onPress={handleBack} testID="settings-render-error-back">
        {t("settings.backToWorkspace")}
      </Button>
    </RenderErrorFallback>
  );
}

// Mount navigation presentation & back-guard hooks eagerly around the Suspense + error boundary so
// compact root transitions, Android Back, and retry recovery stay intact while the Settings chunk loads.
export function LazySettingsScreen(props: SettingsScreenProps) {
  const onContentLayout = useSettingsContentPresented(props.view.kind === "root");
  return (
    <View style={styles.container} onLayout={onContentLayout}>
      <RenderErrorBoundary
        resetKeys={[JSON.stringify(props.view)]}
        onError={logSettingsRenderError}
        renderError={renderSettingsError}
      >
        <LazySettingsBody {...props} />
      </RenderErrorBoundary>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  renderError: {
    flex: 1,
    padding: theme.spacing[4],
    justifyContent: "center",
  },
}));
