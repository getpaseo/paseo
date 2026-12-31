import { useCallback, useState } from "react";
import type { LayoutChangeEvent } from "react-native";

/**
 * Keeps a list at its browsing height while it is searched. A list that shrinks to its matches can
 * leave the page shorter than its scroll position, which slides the search box out from under the
 * cursor.
 */
export function useHeightHeldWhileSearching(searching: boolean) {
  const [height, setHeight] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    setHeight(event.nativeEvent.layout.height);
  }, []);
  return { style: searching ? { minHeight: height } : null, onLayout };
}
