import { PluginClientStateProvider } from "@getpaseo/plugin/client/host";
import { createPluginClientStateSource } from "@/plugins/client-state/source";
import { useMemo } from "react";
import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { usePaneContext } from "@/panels/pane-context";
import { usePanelTab } from "@/panels/panel-instance-attributes";
import { useHosts } from "@/runtime/host-runtime";
import { usePluginHostNavigation } from "@/plugins/host-navigation";
import { resolvePluginPlatform } from "@/plugins/platform";
import { toPluginTheme } from "@/plugins/theme";
import type { Theme } from "@/styles/theme";
import type { BuiltinFilePanelProps, FilePanel } from "./panels";
import type { RenderingFilePanel, SourceFilePanel } from "./catalog";
import { BuiltinFilePanelView } from "./builtin";
import { PluginFilePanelHost } from "./plugin-host";

type Props = Pick<PluginFilePanelProps, "file" | "params" | "revision"> & {
  panel: FilePanel;
  suspendPendingSave?: () => () => void;
  onSaved?: () => void;
};

function BuiltinFilePanelHost({
  panel,
  suspendPendingSave,
  onSaved,
  ...props
}: Omit<BuiltinFilePanelProps, "tab"> & {
  panel: RenderingFilePanel | SourceFilePanel;
  suspendPendingSave?: () => () => void;
  onSaved?: () => void;
}) {
  const tab = usePanelTab({ suspendPendingSave, onSaved });
  return <BuiltinFilePanelView {...props} tab={tab} panel={panel} />;
}

function FilePanelHost({
  panel,
  suspendPendingSave,
  onSaved,
  theme,
  ...input
}: Props & { theme: PluginTheme }) {
  const { workspace } = usePaneContext();
  const { workspaceId, serverId } = workspace;
  const compact = useIsCompactFormFactor();
  const hosts = useHosts();
  const label = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const host = useMemo(() => ({ id: serverId, label }), [serverId, label]);
  const layout = useMemo(() => ({ compact, platform: resolvePluginPlatform() }), [compact]);
  const stateSource = useMemo(() => createPluginClientStateSource(serverId), [serverId]);
  const navigation = usePluginHostNavigation(serverId);
  const props: Omit<BuiltinFilePanelProps, "tab"> = {
    ...input,
    workspaceId,
    theme,
    host,
    layout,
    navigation,
  };
  if (panel.builtin)
    return (
      <PluginClientStateProvider source={stateSource}>
        <BuiltinFilePanelHost
          {...props}
          panel={panel}
          suspendPendingSave={suspendPendingSave}
          onSaved={onSaved}
        />
      </PluginClientStateProvider>
    );
  return (
    <PluginFilePanelHost
      {...props}
      panel={panel}
      suspendPendingSave={suspendPendingSave}
      onSaved={onSaved}
    />
  );
}
const ThemedHost = withUnistyles(FilePanelHost);
const themeMapping = (theme: Theme) => ({ theme: toPluginTheme(theme) });
export function FilePanelView(props: Props) {
  return <ThemedHost {...props} uniProps={themeMapping} />;
}
