import { useCallback, useMemo } from "react";
import { withUnistyles } from "react-native-unistyles";
import type { PluginChangesMenuContext } from "@getpaseo/plugin/client";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import type { Theme } from "@/styles/theme";
import { PluginIconView } from "../icons";
import { useInstalledPlugins } from "../registry";
import {
  freezeChangesMenuContext,
  resolveChangesComparison,
  resolvePluginChangesMenuItems,
  type ResolvedPluginChangesMenuItem,
} from "./model";

export { resolveChangesComparison, resolvePluginChangesMenuItems };

const ThemedPluginIconView = withUnistyles(PluginIconView);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function ChangesMenuPluginItemRow({
  item,
  context,
  onError,
}: {
  item: ResolvedPluginChangesMenuItem;
  context: PluginChangesMenuContext;
  onError?: (message: string) => void;
}) {
  const leading = useMemo(
    () =>
      item.icon !== undefined ? (
        <ThemedPluginIconView icon={item.icon} size={14} uniProps={mutedIconMapping} />
      ) : undefined,
    [item.icon],
  );
  const handleSelect = useCallback(() => {
    void Promise.resolve()
      .then(() => item.onPress(context))
      .catch((error: unknown) => {
        console.warn(`[Plugins] Changes menu item ${item.key} failed`, error);
        onError?.(error instanceof Error ? error.message : String(error));
      });
  }, [context, item, onError]);

  return (
    <DropdownMenuItem
      leading={leading}
      testID={`changes-menu-plugin-${item.pluginId}-${item.itemId}`}
      onSelect={handleSelect}
    >
      {item.title}
    </DropdownMenuItem>
  );
}

export function ChangesMenuPluginItems({
  serverId,
  context,
  onError,
}: {
  serverId: string;
  context: PluginChangesMenuContext;
  onError?: (message: string) => void;
}) {
  const plugins = useInstalledPlugins();
  const frozenContext = useMemo(() => freezeChangesMenuContext(context), [context]);
  const items = useMemo(
    () => resolvePluginChangesMenuItems({ plugins, serverId, context: frozenContext }),
    [frozenContext, plugins, serverId],
  );
  if (items.length === 0) return null;
  return (
    <>
      <DropdownMenuSeparator testID="changes-menu-plugin-separator" />
      {items.map((item) => (
        <ChangesMenuPluginItemRow
          key={item.key}
          item={item}
          context={frozenContext}
          onError={onError}
        />
      ))}
    </>
  );
}
