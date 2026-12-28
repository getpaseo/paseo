import type { WorkspaceRowBadgeProps } from "@getpaseo/plugin/client/ui";
import { createContext, useCallback, useContext, useMemo } from "react";
import { withUnistyles } from "react-native-unistyles";
import {
  type WorkspaceRowBadgeIconProps,
  WorkspaceRowBadgeView,
} from "@/components/sidebar/workspace-row-badge";
import { parsePluginIcon, PluginIconView } from "../icons";

/** The item's title, the accessible name of a badge that has neither a label nor its own. */
export const WorkspaceRowBadgeTitleContext = createContext<string | undefined>(undefined);

const ThemedPluginIconView = withUnistyles(PluginIconView);

/**
 * A plugin's badge on the line under a workspace title, drawn like the row's own badges: one
 * glyph at the line's size and a short word, in the color of the state it reports. The plugin
 * owns the slot, so the badge draws no separator.
 */
export function WorkspaceRowBadge({
  icon,
  label,
  tone = "muted",
  accessibilityLabel,
}: WorkspaceRowBadgeProps) {
  const itemTitle = useContext(WorkspaceRowBadgeTitleContext);
  // Parsed at render, not registration, so an invalid icon throws to the item's boundary.
  const parsedIcon = useMemo(
    () => (icon === undefined ? null : parsePluginIcon("Workspace row badge", icon)),
    [icon],
  );
  const renderIcon = useCallback(
    (uniProps: WorkspaceRowBadgeIconProps) =>
      parsedIcon ? <ThemedPluginIconView icon={parsedIcon} uniProps={uniProps} /> : null,
    [parsedIcon],
  );
  if (!parsedIcon && !label) return null;
  return (
    <WorkspaceRowBadgeView
      icon={parsedIcon ? renderIcon : null}
      label={label || null}
      tone={tone}
      accessibilityLabel={accessibilityLabel ?? (label || itemTitle)}
    />
  );
}
