import { requireNativeView } from "expo";
import {
  useContext,
  useImperativeHandle,
  useMemo,
  useRef,
  useSyncExternalStore,
  type Ref,
} from "react";
import { createPressReset } from "../press-reset";
import { SettledPanelContext } from "@/mobile-panels/settled-panel";
import { withUnistyles } from "react-native-unistyles";
import { View, StyleSheet, type ViewProps } from "react-native";

export interface RowFeedbackHandle {
  acknowledge(): Promise<void>;
}
interface FeedbackProps extends ViewProps {
  ref?: Ref<RowFeedbackHandle>;
  resetKey: string;
  tint?: string;
  radius?: number;
}
const NativeFeedback = withUnistyles(requireNativeView<FeedbackProps>("PaseoPressFeedback"));
const mapTheme = (theme: import("@/styles/theme").Theme) => ({
  tint: theme.colors.interactionHighlight,
  radius: theme.borderRadius.lg,
});
export function RowFeedback({
  ref,
  selected,
}: {
  ref?: Ref<RowFeedbackHandle>;
  selected: boolean;
}) {
  const panel = useContext(SettledPanelContext);
  const nativeRef = useRef<RowFeedbackHandle>(null);
  const reset = useMemo(() => createPressReset(panel), [panel]);
  const revision = useSyncExternalStore(reset.subscribe, reset.getSnapshot);
  useImperativeHandle(
    ref,
    () => ({
      async acknowledge() {
        reset.arm();
        await nativeRef.current?.acknowledge();
      },
    }),
    [reset],
  );
  const resetKey = `${selected}:${revision}`;
  return (
    <View pointerEvents="none" style={styles.overlay}>
      <NativeFeedback
        ref={nativeRef}
        resetKey={resetKey}
        pointerEvents="none"
        style={styles.fill}
        uniProps={mapTheme}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  fill: { flex: 1 },
});
