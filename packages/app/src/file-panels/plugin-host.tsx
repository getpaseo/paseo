import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import { StyleSheet } from "react-native-unistyles";
import { BottomSafeAreaInset } from "@/components/ui/bottom-safe-area-inset";
import { usePanelTab } from "@/panels/panel-instance-attributes";
import { usePaneFocus } from "@/panels/pane-context";
import { usePluginHostNavigation } from "@/plugins/host-navigation";
import { PluginInstallationProvider } from "@/plugins/installation-provider";
import { usePluginOpenScreen } from "@/plugins/navigation";
import { SurfaceErrorBoundary } from "@/plugins/surface-error-boundary";
import { PluginSurfaceScope } from "@/plugins/shortcuts";
import type { BuiltinFilePanelProps, PluginFilePanel } from "./panels";

type PluginFilePanelHostProps = Omit<BuiltinFilePanelProps, "tab"> & {
  panel: PluginFilePanel;
  suspendPendingSave?: () => () => void;
};

function MountedPluginFilePanel({
  panel,
  suspendPendingSave,
  ...props
}: Omit<PluginFilePanelProps, "tab"> & {
  panel: PluginFilePanel;
  suspendPendingSave?: () => () => void;
}) {
  const tab = usePanelTab({ suspendPendingSave });
  const Component = panel.contribution.Component;
  return <Component {...props} tab={tab} />;
}

export function PluginFilePanelHost({
  panel,
  suspendPendingSave,
  ...props
}: PluginFilePanelHostProps) {
  const { plugin, contribution } = panel;
  const openScreen = usePluginOpenScreen(plugin);
  const navigation = usePluginHostNavigation(plugin.serverId, plugin.id);
  const { isInteractive } = usePaneFocus();
  const Component = contribution.Component;
  return (
    <BottomSafeAreaInset style={styles.container} testID="plugin-file-panel-safe-area">
      <SurfaceErrorBoundary installation={plugin} Surface={Component} key={panel.id}>
        <PluginInstallationProvider plugin={plugin}>
          <PluginSurfaceScope active={isInteractive}>
            <MountedPluginFilePanel
              {...props}
              openScreen={openScreen}
              navigation={navigation}
              panel={panel}
              suspendPendingSave={suspendPendingSave}
            />
          </PluginSurfaceScope>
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
