import { useRetainedPanelActive } from "@/components/retained-panel";
import { PluginInstallationProvider } from "@/plugins/installation-provider";
import { usePluginOpenScreen } from "@/plugins/navigation";
import { SurfaceErrorBoundary } from "@/plugins/surface-error-boundary";
import type { BuiltinFilePanelProps, PluginFilePanel } from "./panels";

export function PluginFilePanelHost({
  panel,
  ...props
}: BuiltinFilePanelProps & { panel: PluginFilePanel }) {
  const { plugin, contribution } = panel;
  const openScreen = usePluginOpenScreen(plugin);
  const Component = contribution.Component;
  const visible = useRetainedPanelActive();
  return (
    <SurfaceErrorBoundary installation={plugin} Surface={Component} key={panel.id}>
      <PluginInstallationProvider plugin={plugin}>
        <Component {...props} openScreen={openScreen} visible={visible} />
      </PluginInstallationProvider>
    </SurfaceErrorBoundary>
  );
}
