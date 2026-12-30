export const DEFAULT_AUTO_HEIGHT = { min: 80, max: 1400 } as const;
const DEFAULT_FIXED_HEIGHT = 240;

export interface HtmlFrameSizing {
  autoHeight?: { min?: number; max?: number } | false;
  height?: number;
  fill?: boolean;
  scrollEnabled?: boolean;
}

export interface ResolvedSizing {
  fill: boolean;
  /** Pixel height of the frame; null when `fill` owns the size. */
  height: number | null;
  scrollEnabled: boolean;
  autoSize: boolean;
}

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finite(value: unknown, fallback: number): number {
  return finiteOrUndefined(value) ?? fallback;
}

export function autoHeightBounds(autoHeight: HtmlFrameSizing["autoHeight"]): {
  min: number;
  max: number;
} {
  const explicitMin = autoHeight ? finiteOrUndefined(autoHeight.min) : undefined;
  const explicitMax = autoHeight ? finiteOrUndefined(autoHeight.max) : undefined;
  const rawMax = Math.max(0, explicitMax ?? DEFAULT_AUTO_HEIGHT.max);
  const min =
    explicitMin !== undefined
      ? Math.max(0, explicitMin)
      : Math.min(DEFAULT_AUTO_HEIGHT.min, rawMax);
  const max = Math.max(min, rawMax);
  return { min, max };
}

/** `measured` is the page's content height, or null before the first measure. */
export function resolveSizing(props: HtmlFrameSizing, measured: number | null): ResolvedSizing {
  if (props.fill) {
    return {
      fill: true,
      height: null,
      scrollEnabled: props.scrollEnabled ?? true,
      autoSize: false,
    };
  }
  const explicitHeight = finiteOrUndefined(props.height);
  if (
    props.autoHeight === false ||
    (props.autoHeight === undefined && explicitHeight !== undefined)
  ) {
    return {
      fill: false,
      height: Math.max(0, finite(props.height, DEFAULT_FIXED_HEIGHT)),
      scrollEnabled: props.scrollEnabled ?? true,
      autoSize: false,
    };
  }
  const { min, max } = autoHeightBounds(props.autoHeight);
  const content = measured ?? finite(props.height, min);
  const height = Math.min(max, Math.max(min, content));
  // Inline apps do not scroll inside themselves, unless content outgrew the cap and would be cut off.
  const overflowing = measured !== null && measured > max;
  return {
    fill: false,
    height,
    scrollEnabled: props.scrollEnabled ?? overflowing,
    autoSize: true,
  };
}
