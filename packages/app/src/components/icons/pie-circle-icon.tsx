import type { ReactNode } from "react";
import Svg, { Circle, Path } from "react-native-svg";

/**
 * Geometry in a 24-unit box scaled to the icon size, so the stroke weight matches the lucide
 * icons it sits next to. The outline radius leaves half the stroke inside the box on each side;
 * the pie is inset far enough to read as a separate shape rather than a thick ring.
 */
const VIEW_BOX = 24;
export const PIE_CIRCLE_STROKE_WIDTH = 2;
const OUTLINE_RADIUS = (VIEW_BOX - PIE_CIRCLE_STROKE_WIDTH) / 2;
const CENTER = VIEW_BOX / 2;
const PIE_RADIUS = 7;

/**
 * A circle outline with something drawn inside it, in the same 24-unit box: the pie of
 * `fraction`, or `children` such as a check mark. Work in progress reads as the pie: a CI run
 * that is still going, and an agent that is working.
 */
export function PieCircleIcon({
  size,
  color,
  fraction,
  children,
}: {
  size: number;
  color: string;
  /** The share of the pie filled, clockwise from twelve. Leave out to draw `children` instead. */
  fraction?: number;
  children?: ReactNode;
}) {
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${VIEW_BOX} ${VIEW_BOX}`}>
      <Circle
        cx={CENTER}
        cy={CENTER}
        r={OUTLINE_RADIUS}
        stroke={color}
        strokeWidth={PIE_CIRCLE_STROKE_WIDTH}
        fill="none"
      />
      {fraction === undefined ? children : <Pie fraction={fraction} color={color} />}
    </Svg>
  );
}

/**
 * A filled wedge from the centre, starting at twelve o'clock and sweeping clockwise. A full
 * circle is drawn as a circle rather than an arc: an arc whose start and end points
 * coincide has nothing to sweep between and paints nothing at all.
 */
function Pie({ fraction, color }: { fraction: number; color: string }) {
  if (fraction <= 0) return null;
  if (fraction >= 1) {
    return <Circle cx={CENTER} cy={CENTER} r={PIE_RADIUS} fill={color} />;
  }

  const angle = fraction * 2 * Math.PI;
  const endX = CENTER + PIE_RADIUS * Math.sin(angle);
  const endY = CENTER - PIE_RADIUS * Math.cos(angle);
  const largeArc = fraction > 0.5 ? 1 : 0;
  const d = [
    `M ${CENTER} ${CENTER}`,
    `L ${CENTER} ${CENTER - PIE_RADIUS}`,
    `A ${PIE_RADIUS} ${PIE_RADIUS} 0 ${largeArc} 1 ${endX} ${endY}`,
    "Z",
  ].join(" ");
  return <Path d={d} fill={color} />;
}
