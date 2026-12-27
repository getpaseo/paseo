import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { SPACING, type Theme } from "@/styles/theme";
import { iosGroupColor } from "@/styles/ios-surfaces";
import { isIOS } from "@/constants/platform";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

// Shared presentation primitives for the app's directory trees. Both the Files
// explorer (server-loaded listings) and the Changes view (client-built from diff
// paths) render different data, but their ROWS should look identical — same
// indentation, guides, density, name emphasis, and chevron. Keep those here so the two trees can't
// drift apart.
export const TREE_INDENT_PER_LEVEL = 16;
export const WORKSPACE_FILE_ROW_VERTICAL_PADDING = SPACING[1.5];
export const WORKSPACE_TREE_ICON_SIZE = isIOS ? 18 : 16;
export const WORKSPACE_TREE_LOADING_ICON_SIZE = 14;
export const WORKSPACE_TREE_ICON_LABEL_GAP = isIOS ? SPACING[3] : SPACING[2];
/** Shared painted-edge rail for pane headers, toolbars, and tree/diff rows. */
export const WORKSPACE_PANE_TRAILING_GLYPH_RAIL = isIOS ? SPACING[4] : SPACING[2];

/** Left padding for a row in either workspace tree. */
export function treeRowPaddingLeft(depth: number): number {
  const inset = isIOS ? SPACING[4] : SPACING[3];
  return inset + depth * TREE_INDENT_PER_LEVEL;
}

const INDENT_GUIDE_WIDTH = 1;

/** Left edge of each guide on a row at `depth`: one per ancestor, centred under its chevron. */
export function treeIndentGuideOffsets(depth: number): number[] {
  const chevronCenter = (WORKSPACE_TREE_ICON_SIZE - INDENT_GUIDE_WIDTH) / 2;
  return Array.from({ length: depth }, (_, level) => treeRowPaddingLeft(level) + chevronCenter);
}

/**
 * The ancestor lines of a tree row. Render it first inside the element that paints the row's
 * hover and selection fill, so the lines span the row and stay above the fill.
 */
export function TreeIndentGuides({ depth }: { depth: number }) {
  return treeIndentGuideOffsets(depth).map((left) => (
    <View
      key={left}
      pointerEvents="none"
      style={[styles.indentGuide, inlineUnistylesStyle({ left })]}
      testID="tree-indent-guide"
    />
  ));
}

const foregroundExtraMutedIconColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundExtraMuted,
});

const ThemedChevronRight = withUnistyles(ChevronRight);

/** Rotating disclosure chevron for a directory row (points right; rotates down when expanded). */
export function TreeChevron({ expanded }: { expanded: boolean }) {
  return (
    <View style={expanded ? [styles.chevron, styles.chevronExpanded] : styles.chevron}>
      <ThemedChevronRight
        size={WORKSPACE_TREE_ICON_SIZE}
        uniProps={foregroundExtraMutedIconColorMapping}
      />
    </View>
  );
}

export function WorkspaceTreeSeparator() {
  return (
    <View style={workspaceTreeRowStyles.dividerSurface} pointerEvents="none">
      <View style={workspaceTreeRowStyles.separator} />
    </View>
  );
}

export const workspaceTreeRowStyles = StyleSheet.create((theme: Theme) => ({
  insets: {
    marginHorizontal: theme.spacing[4],
    marginBottom: theme.spacing[4],
  },
  // FlatList doesn't track theme updates on contentContainerStyle. Paint the rows instead.
  group: {
    borderRadius: 20,
    borderCurve: "continuous",
    overflow: "hidden",
  },
  dividerSurface: { backgroundColor: iosGroupColor(theme) },
  separator: {
    height: StyleSheet.hairlineWidth,
    marginLeft: treeRowPaddingLeft(0) + WORKSPACE_TREE_ICON_SIZE + WORKSPACE_TREE_ICON_LABEL_GAP,
    backgroundColor: theme.colors.border,
  },
  row: {
    ...(isIOS ? { backgroundColor: iosGroupColor(theme) } : {}),
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: WORKSPACE_FILE_ROW_VERTICAL_PADDING,
    paddingRight: WORKSPACE_PANE_TRAILING_GLYPH_RAIL,
    minHeight: isIOS ? 50 : undefined,
  },
  name: {
    color: theme.colors.foreground,
    opacity: isIOS ? 1 : 0.76,
    ...(isIOS ? { fontSize: theme.fontSize.lg } : {}),
  },
  nameHovered: { opacity: 1 },
}));

const styles = StyleSheet.create((theme: Theme) => ({
  indentGuide: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: INDENT_GUIDE_WIDTH,
    backgroundColor: theme.colors.treeGuide,
  },
  chevron: {
    width: WORKSPACE_TREE_ICON_SIZE,
    height: WORKSPACE_TREE_ICON_SIZE,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  chevronExpanded: {
    transform: [{ rotate: "90deg" }],
  },
}));
