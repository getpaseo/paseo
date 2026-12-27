import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { MenuHeader } from "@/components/headers/menu-header";
import { RenderErrorBoundary } from "@/components/render-error-boundary";
import { RenderErrorFallback } from "@/components/render-error-fallback";
import { createLazyPanel } from "@/panels/lazy-panel";
import { PanelLoading } from "@/panels/panel-loading";

function logRenderError(error: unknown, componentStack: string | null | undefined): void {
  console.error("[Plugins] Render failed", error, componentStack);
}

function PluginsRenderError({ error, onRetry }: { error: string; onRetry(): void }) {
  const { t } = useTranslation();
  return (
    <View style={styles.container}>
      <MenuHeader title={t("sidebar.plugins.title")} />
      <RenderErrorFallback
        title={t("settings.plugins.states.errorTitle")}
        error={error}
        onRetry={onRetry}
        style={styles.error}
        testID="plugins-render-error"
      />
    </View>
  );
}

function renderError(error: string, retry: () => void) {
  return <PluginsRenderError error={error} onRetry={retry} />;
}

/** The screens carry the directory, Markdown and the settings kit, so they load on first visit. */
function lazyScreen<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  const LazyBody = createLazyPanel<P>(load, <PanelLoading testID="plugins-loading" />);
  return function LazyPluginsScreen(props: P) {
    return (
      <View style={styles.container}>
        <RenderErrorBoundary
          resetKeys={[JSON.stringify(props)]}
          onError={logRenderError}
          renderError={renderError}
        >
          <LazyBody {...props} />
        </RenderErrorBoundary>
      </View>
    );
  };
}

export const PluginsScreen = lazyScreen(
  async () => (await import("./plugins-screen")).PluginsScreen,
);
export const PluginScreen = lazyScreen(async () => (await import("./plugin-screen")).PluginScreen);

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.surface0 },
  error: { flex: 1, padding: theme.spacing[4], justifyContent: "center" },
}));
