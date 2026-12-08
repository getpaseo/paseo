import { memo } from "react";
import Svg, { Circle } from "react-native-svg";
import { withUnistyles } from "react-native-unistyles";
import { StatusMarkFrame, type StatusRingProps } from "@/components/status-ring/frame";
import {
  STATUS_RING_STROKE,
  STATUS_WAITING_DASH_LENGTH,
  STATUS_WAITING_RING_RADIUS,
  STATUS_WAITING_RING_SIZE,
  STATUS_WAITING_START_ANGLE,
} from "@/components/status-ring/geometry";
import { isNative } from "@/constants/platform";
import type { Theme } from "@/styles/theme";
import { getStatusDotColor } from "@/utils/status-dot-color";

const CENTER = STATUS_WAITING_RING_SIZE / 2;

// Wrap the whole SVG: withUnistyles adds a div on web, which cannot sit inside an SVG.
const WaitingRingDashes = withUnistyles(function WaitingRingDashes({ color }: { color?: string }) {
  return (
    <Svg
      width={STATUS_WAITING_RING_SIZE}
      height={STATUS_WAITING_RING_SIZE}
      viewBox={`0 0 ${STATUS_WAITING_RING_SIZE} ${STATUS_WAITING_RING_SIZE}`}
      {...(isNative
        ? { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" }
        : { "aria-hidden": true })}
    >
      <Circle
        cx={CENTER}
        cy={CENTER}
        r={STATUS_WAITING_RING_RADIUS}
        fill="none"
        stroke={color}
        strokeWidth={STATUS_RING_STROKE}
        strokeLinecap="butt"
        strokeDasharray={`${STATUS_WAITING_DASH_LENGTH} ${STATUS_WAITING_DASH_LENGTH}`}
        transform={`rotate(${STATUS_WAITING_START_ANGLE} ${CENTER} ${CENTER})`}
      />
    </Svg>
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
export const StatusWaitingRing = memo(function StatusWaitingRing({ backdrop }: StatusRingProps) {
  return (
    <StatusMarkFrame backdrop={backdrop} testID="status-waiting-ring">
      <WaitingRingDashes uniProps={waitingColorMapping} />
    </StatusMarkFrame>
  );
});
