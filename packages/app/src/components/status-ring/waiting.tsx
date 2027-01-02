import { memo } from "react";
import { View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { StatusMarkFrame, type StatusRingProps } from "@/components/status-ring/frame";
import {
  STATUS_RING_STROKE,
  STATUS_WAITING_RING_RADIUS,
  STATUS_WAITING_RING_SIZE,
  STATUS_WAITING_START_ANGLE,
  statusWaitingDashLength,
} from "@/components/status-ring/geometry";
import { isNative } from "@/constants/platform";
import type { Theme } from "@/styles/theme";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { STATUS_INDICATOR_FILLED_DOT_SIZE } from "@/utils/status-indicator-geometry";

/**
 * The dashed ring in a `size` box, drawn in pixels rather than a scaled view box so the stroke is
 * STATUS_RING_STROKE at every size and only the radius grows.
 */
function WaitingRingSvg({ size, radius, color }: { size: number; radius: number; color?: string }) {
  const center = size / 2;
  const dash = statusWaitingDashLength(radius);
  return (
    <Svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      {...(isNative
        ? { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" }
        : { "aria-hidden": true })}
    >
      <Circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={color}
        strokeWidth={STATUS_RING_STROKE}
        strokeLinecap="butt"
        strokeDasharray={`${dash} ${dash}`}
        transform={`rotate(${STATUS_WAITING_START_ANGLE} ${center} ${center})`}
      />
    </Svg>
  );
}

// Wrap the whole SVG: withUnistyles adds a div on web, which cannot sit inside an SVG.
const WaitingRingDashes = withUnistyles(function WaitingRingDashes({ color }: { color?: string }) {
  return (
    <WaitingRingSvg
      size={STATUS_WAITING_RING_SIZE}
      radius={STATUS_WAITING_RING_RADIUS}
      color={color}
    />
  );
});

const waitingColorMapping = (theme: Theme) => ({
  color: getStatusDotColor({ theme, bucket: "waiting" }) ?? undefined,
});

/**
 * The indicator for an agent that has no turn running and is waiting on something it started:
 * the running ring's frame, stroke and colour, drawn as a dashed circle (a ring of short arcs)
 * with no centre dot and no motion.
 */
export const StatusWaitingRing = memo(function StatusWaitingRing({
  backdrop,
  attention = false,
}: StatusRingProps & {
  /** An unread finish: the attention dot sits in the ring, so the ring does not hide it. */
  attention?: boolean;
}) {
  return (
    <StatusMarkFrame backdrop={backdrop} testID="status-waiting-ring">
      <WaitingRingDashes uniProps={waitingColorMapping} />
      {attention ? (
        <View style={styles.attentionDot} testID="status-waiting-ring-attention" />
      ) : null}
    </StatusMarkFrame>
  );
});

// A lucide circle's centreline radius in its 24-unit box, so the ring sits on the same circle as
// the circle icons beside it (a group header's alert, check and cross).
const ICON_RADIUS_SHARE = 10 / 24;

/**
 * The waiting ring as an icon: drawn in a `size` box like any lucide glyph, for places that set
 * icon sizes and colours, such as a group header or a row badge. Its stroke is the status mark's.
 */
export function WaitingRingIcon({ size, color }: { size: number; color: string }) {
  return (
    <View testID="status-waiting-ring">
      <WaitingRingSvg size={size} radius={size * ICON_RADIUS_SHARE} color={color} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  attentionDot: {
    position: "absolute",
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
  },
}));
