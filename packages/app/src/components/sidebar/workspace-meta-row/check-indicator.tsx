import { Path } from "react-native-svg";
import { withUnistyles } from "react-native-unistyles";
import { PieCircleIcon } from "@/components/icons/pie-circle-icon";
import { useIconStrokeWidth } from "@/components/ui/icon-stroke";
import type { Theme } from "@/styles/theme";
import { toFilledQuarters, type CheckSummary } from "./check-summary";

const CHECK_PATH = "M8 12.5 L11 15.5 L16.5 9";
const CROSS_PATH = "M8.5 8.5 L15.5 15.5 M15.5 8.5 L8.5 15.5";

/**
 * A change request's CI as one glyph: a check inside a circle when everything passed, a
 * cross when anything failed, and a pie filling clockwise from twelve while the run is
 * still going. The three share the circle so a row's CI always occupies the same shape and
 * only its interior changes.
 */
function CheckIndicatorSvg({
  summary,
  size,
  color,
}: {
  summary: CheckSummary;
  size: number;
  color: string;
}) {
  const strokeWidth = useIconStrokeWidth();
  if (summary.state === "running") {
    return <PieCircleIcon size={size} color={color} fraction={toFilledQuarters(summary)} />;
  }
  return (
    <PieCircleIcon size={size} color={color}>
      <Path
        d={summary.state === "passed" ? CHECK_PATH : CROSS_PATH}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </PieCircleIcon>
  );
}

const ThemedCheckIndicatorSvg = withUnistyles(CheckIndicatorSvg);

const COLOR_MAPPINGS: Record<CheckSummary["state"], (theme: Theme) => { color: string }> = {
  passed: (theme) => ({ color: theme.colors.statusSuccess }),
  failed: (theme) => ({ color: theme.colors.statusDanger }),
  running: (theme) => ({ color: theme.colors.statusWarning }),
};

export function CheckIndicator({ summary, size }: { summary: CheckSummary; size: number }) {
  return (
    <ThemedCheckIndicatorSvg
      summary={summary}
      size={size}
      uniProps={COLOR_MAPPINGS[summary.state]}
    />
  );
}
