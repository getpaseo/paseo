import Svg, { Line, Rect } from "react-native-svg";
import { useIconStrokeWidth } from "@/components/ui/icon-stroke";

/**
 * Shared non-iOS rounded-square frame for `tabs`, `sidebar-left`, and `sidebar-right`.
 *
 * Lucide's stock `Square` / `PanelLeft` / `PanelRight` draw an `18×18` box with tight `rx="2"`
 * corners (`19.75dp` ink box at `24dp` / `1.75` stroke), which reads blocky next to rounded
 * toolbar pills and sibling glyphs. Tightening the frame to `17×17` (`18.75dp` ink box at `24dp`,
 * `12.33px` at `16px`) and softening the corners to `rx="3.75"` matches modern rounded tab
 * counters while keeping `99+` clear of the inner stroke and leaving `2` units of flat top/bottom
 * edge before the mirrored sidebar dividers (`9.25` / `14.75`).
 */
export const ROUNDED_FRAME = {
  viewBoxSize: 24,
  x: 3.5,
  y: 3.5,
  width: 17,
  height: 17,
  rx: 3.75,
  leftDividerX: 9.25,
  rightDividerX: 14.75,
} as const;

export interface RoundedFrameIconProps {
  size?: number;
  color?: string;
  strokeWidth?: number;
}

function RoundedFrameSvg({
  size = ROUNDED_FRAME.viewBoxSize,
  color = "currentColor",
  strokeWidth,
  dividerX,
}: RoundedFrameIconProps & { dividerX?: number }) {
  const inheritedStrokeWidth = useIconStrokeWidth();
  const resolvedStrokeWidth = strokeWidth ?? inheritedStrokeWidth;
  const strokeProps = {
    fill: "none" as const,
    stroke: color,
    strokeWidth: resolvedStrokeWidth,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };

  return (
    <Svg
      width={size}
      height={size}
      viewBox={`0 0 ${ROUNDED_FRAME.viewBoxSize} ${ROUNDED_FRAME.viewBoxSize}`}
      {...strokeProps}
    >
      <Rect
        x={ROUNDED_FRAME.x}
        y={ROUNDED_FRAME.y}
        width={ROUNDED_FRAME.width}
        height={ROUNDED_FRAME.height}
        rx={ROUNDED_FRAME.rx}
        {...strokeProps}
      />
      {dividerX !== undefined ? (
        <Line
          x1={dividerX}
          y1={ROUNDED_FRAME.y}
          x2={dividerX}
          y2={ROUNDED_FRAME.y + ROUNDED_FRAME.height}
          {...strokeProps}
        />
      ) : null}
    </Svg>
  );
}

export function RoundedTabFrameIcon(props: RoundedFrameIconProps) {
  return <RoundedFrameSvg {...props} />;
}

export function RoundedSidebarLeftIcon(props: RoundedFrameIconProps) {
  return <RoundedFrameSvg {...props} dividerX={ROUNDED_FRAME.leftDividerX} />;
}

export function RoundedSidebarRightIcon(props: RoundedFrameIconProps) {
  return <RoundedFrameSvg {...props} dividerX={ROUNDED_FRAME.rightDividerX} />;
}
