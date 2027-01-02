import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ResizeHandle } from "./handle";
import { useSplitResize, type SplitResizeInput } from "./use-split-resize";

export interface SplitResizeHandleProps extends SplitResizeInput {
  testID?: string;
}

/** The 1px line between two panes, dragged to trade size between them. */
export function SplitResizeHandle({ testID, ...splitInput }: SplitResizeHandleProps) {
  const resize = useSplitResize(splitInput);

  return (
    <View
      style={splitInput.axis === "horizontal" ? styles.columnDivider : styles.rowDivider}
      testID={testID}
    >
      <ResizeHandle
        placement={splitInput.axis === "horizontal" ? "column-divider" : "row-divider"}
        pressed={resize.pressed}
        testID={testID && `${testID}-separator`}
        highlightTestID={testID && `${testID}-highlight`}
        drag={resize.drag}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const divider = {
    position: "relative",
    flexShrink: 0,
    zIndex: 10,
    backgroundColor: theme.colors.border,
  } as const;
  return {
    columnDivider: { ...divider, width: 1, alignSelf: "stretch" },
    rowDivider: { ...divider, height: 1, width: "100%" },
  };
});
