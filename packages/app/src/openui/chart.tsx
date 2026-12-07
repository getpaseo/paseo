/**
 * Chart 的三种形态，用 react-native-svg 真画。
 *
 * 配色是**静态常量**而不是主题 token：SVG 的 fill/stroke 是第三方组件 props，
 * 主题反应式要走 withUnistyles 包一层，而图表在明暗两套主题下用同一个中间调
 * 蓝灰已经够读（见 docs/unistyles.md 关于非 style props 的说明）。
 * 需要配色跟主题走时，再按文档用 withUnistyles 包 Rect/Path。
 *
 * 宽度靠 onLayout 拿：SVG 要数值宽度，首帧按 320 画，这一块是从消息流里长出来的，
 * 量到之后基本就稳定了。
 */

import { useCallback, useState } from "react";
import { type LayoutChangeEvent, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Svg, { Circle, G, Path, Polyline, Rect } from "react-native-svg";
import { withKeys } from "./keys";

const HEIGHT = 150;
const SERIES_COLORS = ["#3b82f6", "#22c55e", "#f59e0b", "#ef4444", "#a855f7", "#06b6d4"];
const AXIS_COLOR = "#8b8b93";
const EDGE_COLOR = "#ffffff1a";

export const DEFAULT_CHART_WIDTH = 320;

interface ChartPoint {
  key: string;
  label: string;
  value: number;
  ratio: number;
}

export interface OpenUiChartProps {
  kind: string;
  labels: string[];
  values: number[];
}

function toPoints(labels: string[], values: number[]): ChartPoint[] {
  const max = Math.max(...values.map((value) => Math.abs(value)), 1);
  const entries = values.map((value, index) => ({ label: labels[index] ?? "", value }));
  return withKeys(entries, (entry) => `${entry.label}:${entry.value}`).map(({ key, item }) => ({
    key,
    label: item.label,
    value: item.value,
    ratio: Math.abs(item.value) / max,
  }));
}

export function OpenUiChart({ kind, labels, values }: OpenUiChartProps) {
  const [width, setWidth] = useState(DEFAULT_CHART_WIDTH);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    setWidth(event.nativeEvent.layout.width);
  }, []);
  const points = toPoints(labels, values);
  return (
    <View style={styles.container}>
      <View onLayout={handleLayout} style={styles.plot}>
        <Plot kind={kind} points={points} width={width} />
      </View>
      <Legend points={points} pie={kind === "pie"} />
    </View>
  );
}

function Plot({ kind, points, width }: { kind: string; points: ChartPoint[]; width: number }) {
  if (kind === "pie") {
    return <PiePlot points={points} width={width} />;
  }
  if (kind === "line") {
    return <LinePlot points={points} width={width} />;
  }
  return <BarPlot points={points} width={width} />;
}

function BarPlot({ points, width }: { points: ChartPoint[]; width: number }) {
  const slot = width / Math.max(points.length, 1);
  const barWidth = Math.min(slot * 0.6, 48);
  return (
    <Svg width={width} height={HEIGHT}>
      {points.map((point, pointIndex) => {
        const height = Math.max(point.ratio * (HEIGHT - 8), 2);
        return (
          <Rect
            key={point.key}
            x={pointIndex * slot + (slot - barWidth) / 2}
            y={HEIGHT - height}
            width={barWidth}
            height={height}
            rx={3}
            fill={SERIES_COLORS[pointIndex % SERIES_COLORS.length]}
          />
        );
      })}
    </Svg>
  );
}

function LinePlot({ points, width }: { points: ChartPoint[]; width: number }) {
  const step = points.length > 1 ? width / (points.length - 1) : width;
  const coordinates = points.map((point, index) => ({
    x: index * step,
    y: HEIGHT - 4 - point.ratio * (HEIGHT - 12),
  }));
  const polyline = coordinates.map((point) => `${point.x},${point.y}`).join(" ");
  return (
    <Svg width={width} height={HEIGHT}>
      <Polyline points={polyline} fill="none" stroke={AXIS_COLOR} strokeWidth={1} />
      {coordinates.map((point, index) => (
        <Circle
          key={points[index]?.key ?? `pt:${index}`}
          cx={point.x}
          cy={point.y}
          r={3}
          fill={SERIES_COLORS[index % SERIES_COLORS.length]}
        />
      ))}
    </Svg>
  );
}

function arcPath(cx: number, cy: number, radius: number, from: number, to: number): string {
  const start = { x: cx + radius * Math.cos(from), y: cy + radius * Math.sin(from) };
  const end = { x: cx + radius * Math.cos(to), y: cy + radius * Math.sin(to) };
  const largeArc = to - from > Math.PI ? 1 : 0;
  return `M ${cx} ${cy} L ${start.x} ${start.y} A ${radius} ${radius} 0 ${largeArc} 1 ${end.x} ${end.y} Z`;
}

function PiePlot({ points, width }: { points: ChartPoint[]; width: number }) {
  const total = points.reduce((sum, point) => sum + Math.abs(point.value), 0) || 1;
  const radius = Math.min(HEIGHT, width) / 2 - 6;
  let cursor = -Math.PI / 2;
  const slices = points.map((point) => {
    const sweep = (Math.abs(point.value) / total) * Math.PI * 2;
    const path = arcPath(width / 2, HEIGHT / 2, radius, cursor, cursor + sweep);
    cursor += sweep;
    return { path, key: point.key };
  });
  return (
    <Svg width={width} height={HEIGHT}>
      <G>
        {slices.map((slice, sliceIndex) => (
          <Path
            key={slice.key}
            d={slice.path}
            fill={SERIES_COLORS[sliceIndex % SERIES_COLORS.length]}
            stroke={EDGE_COLOR}
            strokeWidth={1}
          />
        ))}
      </G>
    </Svg>
  );
}

function Legend({ points, pie }: { points: ChartPoint[]; pie: boolean }) {
  return (
    <View style={styles.legend}>
      {points.map((point, index) => (
        <View key={point.key} style={styles.legendItem}>
          <View style={pie ? dotStyle(index) : styles.legendDotNeutral} />
          <Text style={styles.legendLabel}>
            {point.label} {point.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** 逐条图例颜色是静态色，不能放进 JSX 内联对象，所以在这里按序号取已注册样式。 */
function dotStyle(index: number) {
  const variants = [
    styles.legendDot0,
    styles.legendDot1,
    styles.legendDot2,
    styles.legendDot3,
    styles.legendDot4,
    styles.legendDot5,
  ];
  return variants[index % variants.length];
}

const styles = StyleSheet.create((theme) => ({
  container: { gap: theme.spacing[2] },
  plot: { width: "100%" },
  legend: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  legendItem: { flexDirection: "row", alignItems: "center", gap: 4 },
  legendDotNeutral: { width: 8, height: 8, borderRadius: 2, backgroundColor: theme.colors.accent },
  legendDot0: { width: 8, height: 8, borderRadius: 2, backgroundColor: SERIES_COLORS[0] },
  legendDot1: { width: 8, height: 8, borderRadius: 2, backgroundColor: SERIES_COLORS[1] },
  legendDot2: { width: 8, height: 8, borderRadius: 2, backgroundColor: SERIES_COLORS[2] },
  legendDot3: { width: 8, height: 8, borderRadius: 2, backgroundColor: SERIES_COLORS[3] },
  legendDot4: { width: 8, height: 8, borderRadius: 2, backgroundColor: SERIES_COLORS[4] },
  legendDot5: { width: 8, height: 8, borderRadius: 2, backgroundColor: SERIES_COLORS[5] },
  legendLabel: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
