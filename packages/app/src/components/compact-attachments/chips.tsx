import { useMemo, type RefObject } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { AttachmentChip } from "./chip";
import { chipNames } from "./entries";
import type { AttachmentEntry } from "./types";

/**
 * Attachments as chips side by side. With `natural`, the row is as wide as its chips want to be
 * whatever room it has, which is how its owner learns whether they fit. Without it the chips
 * shrink to the room, cutting their names. `hidden` keeps the row laid out and measured while
 * something else is shown in its place. It takes no room then, out of the flow, so the line is as
 * wide as what is shown.
 */
export function AttachmentChips({
  entries,
  disabled,
  onOpen,
  natural = false,
  hidden = false,
  rowRef,
  onLayout,
}: {
  entries: readonly AttachmentEntry[];
  disabled: boolean;
  onOpen: (entry: AttachmentEntry) => void;
  natural?: boolean;
  hidden?: boolean;
  rowRef?: RefObject<View | null>;
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const named = useMemo(() => chipNames(entries), [entries]);
  return (
    <View
      ref={rowRef}
      style={rowStyle(natural, hidden)}
      onLayout={onLayout}
      pointerEvents={hidden ? "none" : "auto"}
      aria-hidden={hidden}
      importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
    >
      {named.map((entry) => (
        <AttachmentChip
          key={entry.key}
          entry={entry}
          disabled={disabled}
          onOpen={onOpen}
          hidden={hidden}
        />
      ))}
    </View>
  );
}

function rowStyle(natural: boolean, hidden: boolean) {
  if (hidden) return natural ? styles.naturalHidden : styles.shrinkingHidden;
  return natural ? styles.natural : styles.shrinking;
}

const styles = StyleSheet.create((theme) => {
  const row = {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
  } as const;
  // Not shown, and on the web not even to a query for visible text.
  const concealed = { opacity: 0, ...(isWeb ? { visibility: "hidden" as const } : {}) };
  return {
    natural: { ...row, flexShrink: 0 },
    shrinking: { ...row, flexShrink: 1, minWidth: 0 },
    naturalHidden: {
      ...row,
      flexShrink: 0,
      position: "absolute",
      top: 0,
      left: 0,
      // Measure the full row even when its absolute container would shrink to fit.
      _web: { width: "max-content", maxWidth: "none" },
      ...concealed,
    },
    shrinkingHidden: { ...row, flexShrink: 1, minWidth: 0, ...concealed },
  };
});
