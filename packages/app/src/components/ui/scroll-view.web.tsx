// Web dialogs use ordinary scrolling at every breakpoint. Keep native gesture
// dependencies out of this module's import graph.
import { forwardRef, type ReactElement, type Ref } from "react";
import {
  FlatList as NativeFlatList,
  ScrollView as NativeScrollView,
  type FlatListProps,
  type ScrollViewProps,
} from "react-native";
import { useIsInsideBottomSheet, useSheetScrollMetricsProps } from "./bottom-sheet-scope";

export const ScrollView = forwardRef<NativeScrollView, ScrollViewProps>(
  function ScrollView(props, ref) {
    const inSheet = useIsInsideBottomSheet();
    const metricsProps = useSheetScrollMetricsProps(
      inSheet && !props.horizontal,
      props.onLayout,
      props.onContentSizeChange,
      props.style,
    );
    return <NativeScrollView {...props} {...metricsProps} ref={ref} />;
  },
);

function WebFlatList<Item>(props: FlatListProps<Item>, ref: Ref<NativeFlatList<Item>>) {
  const inSheet = useIsInsideBottomSheet();
  const metricsProps = useSheetScrollMetricsProps(
    inSheet && !props.horizontal,
    props.onLayout,
    props.onContentSizeChange,
    props.style,
  );
  return <NativeFlatList {...props} {...metricsProps} ref={ref} />;
}

export const FlatList = forwardRef(WebFlatList) as <Item>(
  props: FlatListProps<Item> & { ref?: Ref<NativeFlatList<Item>> },
) => ReactElement;
