import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { ToastApi } from "@/components/toast-host";
import type { DiffPalette, DiffSurfaceProps } from "./types";

const PALETTE: DiffPalette = {
  surface: "rgb(1, 2, 3)",
  headerSurface: "rgb(1, 2, 3)",
  border: "rgb(9, 9, 9)",
  foreground: "rgb(240, 240, 240)",
  foregroundMuted: "rgb(120, 120, 120)",
  addition: "rgb(0, 200, 0)",
  deletion: "rgb(200, 0, 0)",
  additionBackground: "rgba(0, 128, 0, 0.15)",
  deletionBackground: "rgba(128, 0, 0, 0.1)",
  emptyBackground: "rgb(1, 2, 3)",
  selection: "rgb(0, 0, 255)",
  headerActiveSurface: "rgb(4, 5, 6)",
  headerBorder: "rgb(7, 8, 9)",
  statusSuccess: "rgb(0, 200, 0)",
  statusDanger: "rgb(200, 0, 0)",
  statusWarning: "rgb(200, 200, 0)",
  syntax: { keyword: "rgb(255, 0, 255)" },
};

export const SILENT_TOASTS: ToastApi = { show: () => () => {}, copied: () => {}, error: () => {} };

// The diff document keeps one set until what is collapsed changes.
const NONE_COLLAPSED: ReadonlySet<string> = new Set();

interface SurfaceOverrides {
  files: ParsedDiffFile[];
  mode?: DiffSurfaceProps["mode"];
  wrapLines?: boolean;
  codeFontSize?: number;
  layout?: "unified" | "split";
  collapsedFilePaths?: ReadonlySet<string>;
  onToggleFile?: DiffSurfaceProps["onToggleFile"];
  contentInsetBottom?: number;
  scrollStateRef?: DiffSurfaceProps["scrollStateRef"];
}

/** Props for a read-only GPUI diff, as the diff document passes them. */
export function surfaceProps({
  mode = { kind: "commit" },
  wrapLines = false,
  codeFontSize = 12,
  layout = "unified",
  collapsedFilePaths = NONE_COLLAPSED,
  onToggleFile = () => {},
  ...rest
}: SurfaceOverrides): DiffSurfaceProps {
  const shared = {
    ...rest,
    displayPreferences: { layout, wrapLines, codeFontSize, monoFontFamily: "monospace" },
    palette: PALETTE,
    headerTypography: { family: "sans-serif", size: 14, statSize: 12 },
    collapsedFilePaths,
    onToggleFile,
    selectedPath: null,
    onSelectPath: () => {},
  };
  return mode.kind === "working"
    ? { ...shared, mode, collapseState: { paths: [...collapsedFilePaths], onChange: () => {} } }
    : { ...shared, mode };
}
