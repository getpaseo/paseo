import type { Ref } from "react";
import { View, type ViewProps } from "react-native";
import { StyleSheet } from "react-native-unistyles";

interface WorkspacePaneSurfaceProps extends ViewProps {
  ref?: Ref<View>;
  /**
   * `false` renders a plain view: no page colour, and none of the pane layout or clipping either.
   * The caller supplies its own layout through `style`. Use it where the surrounding workspace
   * colour must show through, such as the compact phone layout.
   */
  painted?: boolean;
}

/**
 * The page a workspace pane's content sits on. Cards in the new-tab launcher, profiles and the
 * archive list are `surface1`, so they only read as raised against this `surface0` page. Every
 * pane layout renders through it: the split container's panes and the single-pane desktop layout.
 */
export function WorkspacePaneSurface({
  painted = true,
  style,
  ...viewProps
}: WorkspacePaneSurfaceProps) {
  return <View {...viewProps} style={painted ? [styles.surface, style] : style} />;
}

const styles = StyleSheet.create((theme) => ({
  surface: {
    position: "relative",
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
    overflow: "hidden",
  },
}));
