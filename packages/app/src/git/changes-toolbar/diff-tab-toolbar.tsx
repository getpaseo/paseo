import { withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import Columns2 from "lucide-react-native/icons/columns-2";
import ListChevronsDownUp from "lucide-react-native/icons/list-chevrons-down-up";
import ListChevronsUpDown from "lucide-react-native/icons/list-chevrons-up-down";
import Pilcrow from "lucide-react-native/icons/pilcrow";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import WrapText from "lucide-react-native/icons/text-wrap";
import { extraMutedIconColorMapping } from "@/components/ui/icon-color";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { paneContentToolbarIconSize, ToolbarButton } from "@/components/ui/pane-content-toolbar";
import type { DiffDisplayOptions, DiffTabView, RefreshAction } from "./changes-view";
import type { ChangesComparison } from "./changes-row";
import { ViewMenu } from "./view-menu";
import { ChangesToolbarRow } from "./toolbar-row";
import { useDiffOptionLabels } from "./use-diff-option-labels";

const ThemedColumns2 = withUnistyles(Columns2);
const ThemedListChevronsDownUp = withUnistyles(ListChevronsDownUp);
const ThemedListChevronsUpDown = withUnistyles(ListChevronsUpDown);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedPilcrow = withUnistyles(Pilcrow);
const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedWrapText = withUnistyles(WrapText);

/** A Diff tab has room for its options as buttons, and the panel beside it says the rest. */
export function DiffTabToolbar({
  view,
  compact,
  comparison,
}: {
  view: DiffTabView;
  compact: boolean;
  comparison: ChangesComparison;
}) {
  const controls = (
    <>
      {view.refresh ? <RefreshButton refresh={view.refresh} compact={compact} /> : null}
      <DiffOptionButtons options={view.diffOptions} compact={compact} />
    </>
  );
  return (
    <ChangesToolbarRow
      compact={compact}
      testID="changes-header"
      trailing="glyph"
      controls={controls}
    >
      {comparison.latestTurn && <ViewMenu comparison={comparison} />}
    </ChangesToolbarRow>
  );
}

function DiffOptionButtons({
  options,
  compact,
}: {
  options: DiffDisplayOptions;
  compact: boolean;
}) {
  const labels = useDiffOptionLabels(options);
  const iconSize = paneContentToolbarIconSize(compact);
  return (
    <>
      {options.collapse ? (
        <ToolbarButton
          compact={compact}
          label={labels.collapse}
          testID="changes-toggle-collapse-all"
          onPress={
            options.collapse.allFilesCollapsed
              ? options.collapse.onExpandAll
              : options.collapse.onCollapseAll
          }
        >
          {options.collapse.allFilesCollapsed ? (
            <ThemedListChevronsUpDown size={iconSize} uniProps={extraMutedIconColorMapping} />
          ) : (
            <ThemedListChevronsDownUp size={iconSize} uniProps={extraMutedIconColorMapping} />
          )}
        </ToolbarButton>
      ) : null}
      {options.layout ? (
        <ToolbarButton
          compact={compact}
          label={labels.layout}
          selected={options.layout.value === "split"}
          testID="changes-toggle-layout"
          onPress={options.layout.onToggle}
        >
          <ThemedColumns2 size={iconSize} uniProps={extraMutedIconColorMapping} />
        </ToolbarButton>
      ) : null}
      <ToolbarButton
        compact={compact}
        label={labels.whitespace}
        selected={options.hideWhitespace}
        testID="changes-toggle-whitespace"
        onPress={options.onToggleHideWhitespace}
      >
        <ThemedPilcrow size={iconSize} uniProps={extraMutedIconColorMapping} />
      </ToolbarButton>
      <ToolbarButton
        compact={compact}
        label={labels.wrapLines}
        selected={options.wrapLines}
        testID="changes-toggle-wrap-lines"
        onPress={options.onToggleWrapLines}
      >
        <ThemedWrapText size={iconSize} uniProps={extraMutedIconColorMapping} />
      </ToolbarButton>
    </>
  );
}

function RefreshButton({ refresh, compact }: { refresh: RefreshAction; compact: boolean }) {
  const { t } = useTranslation();
  const iconSize = paneContentToolbarIconSize(compact);
  return (
    <ToolbarButton
      label={t(
        refresh.isRefreshing ? "workspace.git.diff.refreshing" : "workspace.git.diff.refresh",
      )}
      compact={compact}
      disabled={refresh.isRefreshing}
      testID="changes-refresh"
      onPress={refresh.onRefresh}
    >
      {refresh.isRefreshing ? (
        <ThemedLoadingSpinner size={iconSize} uniProps={extraMutedIconColorMapping} />
      ) : (
        <ThemedRotateCw size={iconSize} uniProps={extraMutedIconColorMapping} />
      )}
    </ToolbarButton>
  );
}
