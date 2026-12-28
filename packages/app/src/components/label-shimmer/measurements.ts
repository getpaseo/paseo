import { useCallback, useMemo, useState } from "react";
import type { LayoutChangeEvent } from "react-native";
import { isNative, isWeb } from "@/constants/platform";
import type { LabelMeasurements, LabelRowSize, LabelSpan } from "./sweep";

type LayoutHandler = (event: LayoutChangeEvent) => void;

export interface LabelMeasuring {
  measurements: LabelMeasurements;
  /** Attach each to its element's `onLayout`. One that is undefined needs no measuring. */
  onRowLayout: LayoutHandler | undefined;
  onLabelLayout: LayoutHandler | undefined;
  onSecondaryLayout: LayoutHandler | undefined;
}

const UNMEASURED_ROW_SIZE: LabelRowSize = { width: 0, height: 0 };
const UNMEASURED_SPAN: LabelSpan = { x: 0, width: 0 };

// Layout reports sub-pixel noise; a measurement that moved less than half a pixel is the same one.
function isSameMeasurement(previous: number, next: number): boolean {
  return Math.abs(previous - next) <= 0.5;
}

function isSameSpan(previous: LabelSpan, x: number, width: number): boolean {
  return isSameMeasurement(previous.x, x) && isSameMeasurement(previous.width, width);
}

/**
 * Measures a label row for its shimmer. The web highlight follows the two pieces of text; the
 * native one crosses the whole row.
 */
export function useLabelMeasurements(shimmering: boolean): LabelMeasuring {
  const [rowSize, setRowSize] = useState(UNMEASURED_ROW_SIZE);
  const [labelSpan, setLabelSpan] = useState(UNMEASURED_SPAN);
  const [secondarySpan, setSecondarySpan] = useState(UNMEASURED_SPAN);

  const handleRowLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setRowSize((previous) =>
      isSameMeasurement(previous.width, width) && isSameMeasurement(previous.height, height)
        ? previous
        : { width, height },
    );
  }, []);
  const handleLabelLayout = useCallback((event: LayoutChangeEvent) => {
    const { x, width } = event.nativeEvent.layout;
    setLabelSpan((previous) => (isSameSpan(previous, x, width) ? previous : { x, width }));
  }, []);
  const handleSecondaryLayout = useCallback((event: LayoutChangeEvent) => {
    const { x, width } = event.nativeEvent.layout;
    setSecondarySpan((previous) => (isSameSpan(previous, x, width) ? previous : { x, width }));
  }, []);

  const measurements = useMemo(
    () => ({ rowSize, labelSpan, secondarySpan }),
    [rowSize, labelSpan, secondarySpan],
  );

  return {
    measurements,
    onRowLayout: isNative && shimmering ? handleRowLayout : undefined,
    // React Native Web only observes a node when onLayout exists at mount. Measure while idle too,
    // so a retained row has its dimensions when it starts shimmering.
    onLabelLayout: isWeb ? handleLabelLayout : undefined,
    onSecondaryLayout: isWeb ? handleSecondaryLayout : undefined,
  };
}
