import { FONT_SIZE, SPACING } from "@/styles/theme";

/** Baseline line heights shared by the row styles and the virtual list. */
const LINE_HEIGHT = {
  /** A row with no subtitle. Also the icon slot, so the icon centers on the title. */
  singleLine: 20,
  title: 18,
  subtitle: 16,
  /** The matched-agent line under a workspace's subtitle. */
  agent: 16,
  sectionLabel: 16,
} as const;

/** Space around a section's label and around the rule between sections. */
export const COMMAND_CENTER_SECTION_GAP = SPACING[2];
const SECTION_DIVIDER_THICKNESS = 1;

export interface CommandCenterListMetrics {
  singleLineRow: number;
  twoLineRow: number;
  /** A workspace row that also names the agent the query matched. */
  threeLineRow: number;
  /** A section label and the gaps around it. */
  sectionTitle: number;
  /** The rule between two sections and the gaps around it. */
  sectionDivider: number;
}

function scaleHeight(height: number, baseFontSize: number): number {
  const scale = Math.max(1, baseFontSize / FONT_SIZE.base);
  return Math.round(height * scale);
}

export function getCommandCenterLineHeight(line: keyof typeof LINE_HEIGHT, baseFontSize: number) {
  return scaleHeight(LINE_HEIGHT[line], baseFontSize);
}

export function getCommandCenterListMetrics(
  baseFontSize: number,
  compact: boolean,
): CommandCenterListMetrics {
  // At the baseline font size, compact single-line rows have a 44pt touch target.
  const rowInsets = 2 * (compact ? SPACING[3] : SPACING[1.5]);
  const { singleLine, title, subtitle, agent } = LINE_HEIGHT;
  return {
    singleLineRow: scaleHeight(rowInsets + singleLine, baseFontSize),
    twoLineRow: scaleHeight(rowInsets + title + subtitle, baseFontSize),
    threeLineRow: scaleHeight(rowInsets + title + subtitle + agent, baseFontSize),
    // Section gaps and divider rules are independent of typography.
    sectionTitle:
      2 * COMMAND_CENTER_SECTION_GAP + getCommandCenterLineHeight("sectionLabel", baseFontSize),
    sectionDivider: 2 * COMMAND_CENTER_SECTION_GAP + SECTION_DIVIDER_THICKNESS,
  };
}
