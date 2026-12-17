import Svg, { Path } from "react-native-svg";
import { useIconStrokeWidth } from "@/components/ui/icon-stroke";

/**
 * Lucide's folder outline cut into dashes, so the group of workspaces with no project never
 * reads as a project that happens to be called "No project". The gaps are placed by hand on the
 * straight runs, leaving the corners and the tab whole: a dash pattern laid along the stock path
 * breaks the tab at arbitrary points, and dots blur into a faint ring at 16 points.
 */
const DASHED_FOLDER_SEGMENTS = [
  "M17 6h3a2 2 0 0 1 2 2v2",
  "M22 14v4a2 2 0 0 1-2 2h-3",
  "M13 20h-2",
  "M7 20H4a2 2 0 0 1-2-2v-4",
  "M2 10V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.67.9l.81 1.2a2 2 0 0 0 1.69.9H13",
];

/** The folder that stands for "No project" wherever workspaces are grouped by project. */
export function NoProjectFolderIcon({
  size,
  color,
  strokeWidth,
}: {
  size: number;
  color: string;
  strokeWidth?: number;
}) {
  const inheritedStrokeWidth = useIconStrokeWidth();
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={strokeWidth ?? inheritedStrokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {DASHED_FOLDER_SEGMENTS.map((d) => (
        <Path key={d} d={d} />
      ))}
    </Svg>
  );
}
