import { memo } from "react";
import { StyleSheet as RNStyleSheet, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { StatusMarkFrame, type StatusRingProps } from "@/components/status-ring/frame";
import {
  STATUS_RING_STROKE,
  STATUS_WAITING_DASH_COUNT,
  STATUS_WAITING_DASH_LENGTH,
  STATUS_WAITING_RING_SIZE,
} from "@/components/status-ring/geometry";
import { getStatusDotColor } from "@/utils/status-dot-color";

// Each wrapper is a full waiting-ring box turned around its centre, holding a dash at the top and one at
// the bottom, so half as many wrappers as dashes put every dash on the ring.
const WRAPPER_TURNS = Array.from({ length: STATUS_WAITING_DASH_COUNT / 2 }, (_, index) => ({
  transform: [{ rotate: `${(index * 360) / STATUS_WAITING_DASH_COUNT}deg` }],
}));
const wrapperStyles = RNStyleSheet.create({
  wrapper: {
    position: "absolute",
    width: STATUS_WAITING_RING_SIZE,
    height: STATUS_WAITING_RING_SIZE,
    alignItems: "center",
    justifyContent: "space-between",
  },
});

/**
 * The indicator for an agent that has no turn running and is waiting on something it started:
 * the running ring's frame, stroke and colour, drawn as flat dashes in a smaller ring centred in it,
 * with no centre dot and no motion.
 */
export const StatusWaitingRing = memo(function StatusWaitingRing({ backdrop }: StatusRingProps) {
  return (
    <StatusMarkFrame backdrop={backdrop} testID="status-waiting-ring">
      {WRAPPER_TURNS.map((turn) => (
        <View key={turn.transform[0].rotate} style={[wrapperStyles.wrapper, turn]}>
          <View style={styles.dash} />
          <View style={styles.dash} />
        </View>
      ))}
    </StatusMarkFrame>
  );
});

const styles = StyleSheet.create((theme) => ({
  dash: {
    width: STATUS_WAITING_DASH_LENGTH,
    height: STATUS_RING_STROKE,
    backgroundColor: getStatusDotColor({ theme, bucket: "waiting" }) ?? undefined,
  },
}));
