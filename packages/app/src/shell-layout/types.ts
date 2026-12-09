import type { EdgeInsets } from "react-native-safe-area-context";
import type { TopBand, WindowLayout, WindowLayoutRect } from "@/window-layout/model";

/** Primitive 1: Single atomic snapshot of the physical window. One clock per platform. */
export interface ViewportSnapshot {
  readonly width: number;
  readonly height: number;
  readonly safeArea: Readonly<EdgeInsets>;
  /** Safe area before any inner surface consumes edges; used by full-bleed overlays. */
  readonly windowSafeArea: Readonly<EdgeInsets>;
  readonly topBand: TopBand | null;
  readonly divisions: readonly WindowLayoutRect[];
  readonly verticalBarEdge: "none" | "leading" | "trailing";
  readonly verticalBar: WindowLayoutRect | null;
  readonly occlusions: readonly WindowLayoutRect[];
  readonly fontScale: number;
}

/** Atomic geometry payload emitted by native `PaseoWindowLayout` (iOS and Android). */
export interface NativeWindowGeometryEvent extends WindowLayout {
  safeAreaInsets?: EdgeInsets | null;
  fontScale?: number | null;
}

export interface ViewportCornerObstruction {
  readonly width: number;
  readonly height: number;
}

export interface ViewportChromeObstruction {
  readonly topLeft: ViewportCornerObstruction | null;
  readonly topRight: ViewportCornerObstruction | null;
}
