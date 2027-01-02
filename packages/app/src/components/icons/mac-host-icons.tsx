import type { StyleProp, ViewStyle } from "react-native";
import Svg, { Circle, Line, Path, Rect } from "react-native-svg";
import { ICON_STROKE_WIDTH } from "@/styles/theme";

export interface MacHostIconProps {
  size?: number;
  color?: string;
  strokeWidth?: number;
  style?: StyleProp<ViewStyle>;
}

export function MacBookIcon({
  size = 16,
  color = "currentColor",
  strokeWidth = ICON_STROKE_WIDTH,
  style,
}: MacHostIconProps) {
  const baseStrokeWidth = Number((strokeWidth + 0.35).toFixed(2));
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
      <Path
        d="M4.25 17.75V6.75A1.75 1.75 0 0 1 6 5h12a1.75 1.75 0 0 1 1.75 1.75v11"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path d="M9.6 5.1h4.8v1a.8.8 0 0 1-.8.8h-3.2a.8.8 0 0 1-.8-.8v-1Z" fill={color} />
      <Line
        x1={2}
        y1={18.1}
        x2={22}
        y2={18.1}
        stroke={color}
        strokeWidth={baseStrokeWidth}
        strokeLinecap="round"
      />
    </Svg>
  );
}

export function IMacIcon({
  size = 16,
  color = "currentColor",
  strokeWidth = ICON_STROKE_WIDTH,
  style,
}: MacHostIconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
      <Rect
        x={2.5}
        y={3.5}
        width={19}
        height={13.25}
        rx={1.75}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinejoin="round"
      />
      <Path
        d="M2.5 14.15h19v1.1A1.5 1.5 0 0 1 20 16.75H4a1.5 1.5 0 0 1-1.5-1.5v-1.1Z"
        fill={color}
      />
      <Path d="M10.4 16.75h3.2l.65 3.15h-4.5l.65-3.15Z" fill={color} />
      <Line
        x1={7.75}
        y1={20.1}
        x2={16.25}
        y2={20.1}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
      />
    </Svg>
  );
}

export function MacMiniIcon({
  size = 16,
  color = "currentColor",
  strokeWidth = ICON_STROKE_WIDTH,
  style,
}: MacHostIconProps) {
  const portStrokeWidth = Number(Math.max(1.25, strokeWidth - 0.15).toFixed(2));
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
      <Rect
        x={2.25}
        y={8.75}
        width={19.5}
        height={6.5}
        rx={1.75}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinejoin="round"
      />
      <Line
        x1={5.75}
        y1={11.1}
        x2={5.75}
        y2={12.9}
        stroke={color}
        strokeWidth={portStrokeWidth}
        strokeLinecap="round"
      />
      <Line
        x1={8}
        y1={11.1}
        x2={8}
        y2={12.9}
        stroke={color}
        strokeWidth={portStrokeWidth}
        strokeLinecap="round"
      />
      <Circle cx={17.85} cy={12} r={0.9} fill={color} />
    </Svg>
  );
}

export function MacStudioIcon({
  size = 16,
  color = "currentColor",
  strokeWidth = ICON_STROKE_WIDTH,
  style,
}: MacHostIconProps) {
  const portStrokeWidth = Number(Math.max(1.25, strokeWidth - 0.15).toFixed(2));
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
      <Rect
        x={2.25}
        y={6}
        width={19.5}
        height={11.75}
        rx={2}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinejoin="round"
      />
      <Line
        x1={5.5}
        y1={13.4}
        x2={5.5}
        y2={15.1}
        stroke={color}
        strokeWidth={portStrokeWidth}
        strokeLinecap="round"
      />
      <Line
        x1={7.75}
        y1={13.4}
        x2={7.75}
        y2={15.1}
        stroke={color}
        strokeWidth={portStrokeWidth}
        strokeLinecap="round"
      />
      <Line
        x1={10.4}
        y1={14.25}
        x2={14.4}
        y2={14.25}
        stroke={color}
        strokeWidth={portStrokeWidth}
        strokeLinecap="round"
      />
      <Circle cx={18.1} cy={14.25} r={0.9} fill={color} />
    </Svg>
  );
}

const MAC_PRO_GRILLE_DOTS = [
  { cx: 9.25, cy: 9.1 },
  { cx: 12, cy: 9.1 },
  { cx: 14.75, cy: 9.1 },
  { cx: 10.6, cy: 12 },
  { cx: 13.4, cy: 12 },
  { cx: 9.25, cy: 14.9 },
  { cx: 12, cy: 14.9 },
  { cx: 14.75, cy: 14.9 },
] as const;

export function MacProIcon({
  size = 16,
  color = "currentColor",
  strokeWidth = ICON_STROKE_WIDTH,
  style,
}: MacHostIconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
      <Path
        d="M7.25 5.25V3.5a1.25 1.25 0 0 1 2.5 0v1.75"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="M14.25 5.25V3.5a1.25 1.25 0 0 1 2.5 0v1.75"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Rect
        x={5.25}
        y={5.25}
        width={13.5}
        height={13.5}
        rx={1.75}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinejoin="round"
      />
      <Line
        x1={8}
        y1={18.75}
        x2={8}
        y2={21.5}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
      />
      <Line
        x1={16}
        y1={18.75}
        x2={16}
        y2={21.5}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
      />
      {MAC_PRO_GRILLE_DOTS.map((dot) => (
        <Circle key={`${dot.cx}:${dot.cy}`} cx={dot.cx} cy={dot.cy} r={0.82} fill={color} />
      ))}
    </Svg>
  );
}
