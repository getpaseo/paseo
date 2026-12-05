import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import { StyleSheet } from "react-native-unistyles";
import { BottomSafeAreaInset } from "@/components/ui/bottom-safe-area-inset";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { usePanelTab } from "@/panels/panel-instance-attributes";
import { PluginInstallationProvider } from "@/plugins/installation-provider";
import { usePluginOpenScreen } from "@/plugins/navigation";
import { SurfaceErrorBoundary } from "@/plugins/surface-error-boundary";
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
  const visible = useRetainedPanelActive();
  const Component = panel.contribution.Component;
  return <Component {...props} tab={tab} visible={visible} />;
}

export function PluginFilePanelHost({
  panel,
  suspendPendingSave,
  ...props
}: PluginFilePanelHostProps) {
  const { plugin, contribution } = panel;
  const openScreen = usePluginOpenScreen(plugin);
  const Component = contribution.Component;
  return (
    <BottomSafeAreaInset style={styles.container} testID="plugin-file-panel-safe-area">
      <SurfaceErrorBoundary installation={plugin} Surface={Component} key={panel.id}>
        <PluginInstallationProvider plugin={plugin}>
          <MountedPluginFilePanel
            {...props}
            openScreen={openScreen}
            panel={panel}
            suspendPendingSave={suspendPendingSave}
          />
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
