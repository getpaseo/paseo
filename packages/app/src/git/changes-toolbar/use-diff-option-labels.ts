import { useTranslation } from "react-i18next";
import type { DiffDisplayOptions } from "./changes-view";

/** What pressing each diff option does next, worded the same in the menu and in a Diff tab. */
export function useDiffOptionLabels(options: DiffDisplayOptions) {
  const { t } = useTranslation();
  return {
    collapse: options.collapse?.allFilesCollapsed
      ? t("workspace.git.diff.expandAllFiles")
      : t("workspace.git.diff.collapseAllFiles"),
    whitespace: options.hideWhitespace
      ? t("workspace.git.diff.showWhitespace")
      : t("workspace.git.diff.hideWhitespace"),
    wrapLines: options.wrapLines
      ? t("workspace.git.diff.scrollLongLines")
      : t("workspace.git.diff.wrapLongLines"),
    layout:
      options.layout?.value === "split"
        ? t("workspace.git.diff.switchToUnified")
        : t("workspace.git.diff.switchToSplit"),
  };
}
