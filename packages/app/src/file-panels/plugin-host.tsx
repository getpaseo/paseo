import { useMemo } from "react";
import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import { StyleSheet } from "react-native-unistyles";
import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { BottomSafeAreaInset } from "@/components/ui/bottom-safe-area-inset";
import { usePanelTab } from "@/panels/panel-instance-attributes";
import { usePaneFocus } from "@/panels/pane-context";
import { PluginInstallationProvider } from "@/plugins/installation-provider";
import { usePluginOpenScreen } from "@/plugins/navigation";
import { SurfaceErrorBoundary } from "@/plugins/surface-error-boundary";
import { PluginSurfaceScope } from "@/plugins/shortcuts";
import type { BuiltinFilePanelProps, PluginFilePanel } from "./panels";

type PluginFilePanelHostProps = Omit<BuiltinFilePanelProps, "tab"> & {
  panel: PluginFilePanel;
  suspendPendingSave?: () => () => void;
  onSaved?: () => void;
};

function MountedPluginFilePanel({
  panel,
  suspendPendingSave,
  onSaved,
  ...props
}: Omit<PluginFilePanelProps, "tab"> & {
  panel: PluginFilePanel;
  suspendPendingSave?: () => () => void;
  onSaved?: () => void;
}) {
  const tab = usePanelTab({ suspendPendingSave, onSaved });
  const Component = panel.contribution.Component;
  return <Component {...props} tab={tab} />;
}

export function PluginFilePanelHost({
  panel,
  suspendPendingSave,
  onSaved,
  ...props
}: PluginFilePanelHostProps) {
  const { plugin, contribution } = panel;
  const openScreen = usePluginOpenScreen(plugin);
  const { isInteractive } = usePaneFocus();
  const Component = contribution.Component;
  const occurrenceContext = useMemo(
    () => ({
      occurrenceKey: `plugin-file-panel:${plugin.serverId}:${plugin.id}:${panel.id}:${props.file.path}`,
      ephemeral: true,
    }),
    [panel.id, plugin.id, plugin.serverId, props.file.path],
  );
  return (
    <BottomSafeAreaInset style={styles.container} testID="plugin-file-panel-safe-area">
      <SurfaceErrorBoundary installation={plugin} Surface={Component} key={panel.id}>
        <PluginInstallationProvider plugin={plugin}>
          <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
            <PluginSurfaceScope active={isInteractive}>
              <MountedPluginFilePanel
                {...props}
                openScreen={openScreen}
                panel={panel}
                suspendPendingSave={suspendPendingSave}
                onSaved={onSaved}
              />
            </PluginSurfaceScope>
          </MarkdownOccurrenceContext.Provider>
        </PluginInstallationProvider>
      </SurfaceErrorBoundary>
    </BottomSafeAreaInset>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
  },
});
