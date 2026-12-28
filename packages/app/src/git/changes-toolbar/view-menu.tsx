import { useCallback } from "react";
import { Text } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { extraMutedIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import {
  isToolbarLabelTriggerHighlighted,
  ToolbarLabelTriggerIcon,
  toolbarLabelTriggerStyle,
  toolbarLabelTriggerTextStyle,
} from "@/components/ui/toolbar-label-trigger";
import type { ChangesComparison } from "./changes-row";
import type { WorkingDiffComparison } from "@/git/working-diff-comparison";
import type { ChangesPanelView, DiffDisplayOptions, RefreshAction } from "./changes-view";
import { useDiffOptionLabels } from "./use-diff-option-labels";

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const REFRESHING_ICON = <ThemedLoadingSpinner size={16} uniProps={mutedIconColorMapping} />;

/** Which changes to list, and how. */
export function ViewMenu({
  comparison,
  view,
}: {
  comparison: Pick<ChangesComparison, "latestTurn" | "mode" | "onSelectMode"> & {
    committedDescription?: string;
  };
  view?: ChangesPanelView;
}) {
  const { t } = useTranslation();
  const { mode, onSelectMode, committedDescription, latestTurn } = comparison;
  const current = latestTurn?.active ? null : mode;
  const latestTurnLabel = t("workspace.git.diff.latestTurn");
  const modeLabels: Record<WorkingDiffComparison, string> = {
    all: t("workspace.git.diff.all"),
    uncommitted: t("workspace.git.diff.uncommitted"),
    base: t("workspace.git.diff.committed"),
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        testID="changes-diff-status-trigger"
        style={toolbarLabelTriggerStyle}
        accessibilityRole="button"
        accessibilityLabel={t("workspace.git.diff.diffMode")}
      >
        {(state) => (
          <>
            <Text
              style={toolbarLabelTriggerTextStyle(isToolbarLabelTriggerHighlighted(state))}
              numberOfLines={1}
            >
              {latestTurn?.active ? latestTurnLabel : modeLabels[mode]}
            </Text>
            <ToolbarLabelTriggerIcon>
              <ThemedChevronDown size={12} uniProps={extraMutedIconColorMapping} />
            </ToolbarLabelTriggerIcon>
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" width={240} testID="changes-diff-status-menu">
        <DiffModeItem
          mode="all"
          label={modeLabels.all}
          current={current}
          testID="changes-diff-mode-all"
          onSelect={onSelectMode}
        />
        <DiffModeItem
          mode="uncommitted"
          label={modeLabels.uncommitted}
          current={current}
          testID="changes-diff-mode-uncommitted"
          onSelect={onSelectMode}
        />
        <DiffModeItem
          mode="base"
          label={modeLabels.base}
          description={committedDescription}
          current={current}
          testID="changes-diff-mode-committed"
          onSelect={onSelectMode}
        />
        {latestTurn && (
          <DropdownMenuItem
            testID="changes-diff-mode-latest-turn"
            description={t("workspace.git.diff.latestTurnDescription")}
            selected={latestTurn.active}
            onSelect={latestTurn.onSelect}
          >
            {latestTurnLabel}
          </DropdownMenuItem>
        )}
        {view?.diffOptions ? <DiffDisplayItems options={view.diffOptions} /> : null}
        {view?.diffPlacement ? <DiffPlacementItems placement={view.diffPlacement} /> : null}
        {view?.refresh ? <RefreshItem refresh={view.refresh} /> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DiffModeItem({
  mode,
  label,
  description,
  current,
  testID,
  onSelect,
}: {
  mode: WorkingDiffComparison;
  label: string;
  description?: string;
  current: WorkingDiffComparison | null;
  testID: string;
  onSelect: (mode: WorkingDiffComparison) => void;
}) {
  const handleSelect = useCallback(() => onSelect(mode), [mode, onSelect]);
  return (
    <DropdownMenuItem
      testID={testID}
      selected={mode === current}
      description={description}
      onSelect={handleSelect}
    >
      {label}
    </DropdownMenuItem>
  );
}

function DiffDisplayItems({ options }: { options: DiffDisplayOptions }) {
  const { t } = useTranslation();
  const labels = useDiffOptionLabels(options);
  return (
    <>
      <DropdownMenuSeparator />
      {options.collapse ? (
        <DropdownMenuItem
          testID="changes-toggle-collapse-all"
          onSelect={
            options.collapse.allFilesCollapsed
              ? options.collapse.onExpandAll
              : options.collapse.onCollapseAll
          }
        >
          {labels.collapse}
        </DropdownMenuItem>
      ) : null}
      {options.layout ? (
        <DropdownMenuItem
          selected={options.layout.value === "split"}
          testID="changes-toggle-layout"
          onSelect={options.layout.onToggle}
        >
          {t("workspace.git.diff.split")}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        testID="changes-toggle-whitespace"
        onSelect={options.onToggleHideWhitespace}
      >
        {labels.whitespace}
      </DropdownMenuItem>
      <DropdownMenuItem testID="changes-toggle-wrap-lines" onSelect={options.onToggleWrapLines}>
        {labels.wrapLines}
      </DropdownMenuItem>
    </>
  );
}

function DiffPlacementItems({
  placement,
}: {
  placement: NonNullable<ChangesPanelView["diffPlacement"]>;
}) {
  const { t } = useTranslation();
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        selected={placement.inline}
        testID="changes-toggle-inline-diff"
        onSelect={placement.onToggleInline}
      >
        {t("workspace.git.diff.inlineDiff")}
      </DropdownMenuItem>
      <DropdownMenuItem testID="changes-open-tab" onSelect={placement.onOpenTab}>
        {t("workspace.git.diff.openDiffTab")}
      </DropdownMenuItem>
    </>
  );
}

/** The menu stays open, because the row is the only place that shows the refresh running. */
function RefreshItem({ refresh }: { refresh: RefreshAction }) {
  const { t } = useTranslation();
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        testID="changes-refresh"
        closeOnSelect={false}
        disabled={refresh.isRefreshing}
        aria-busy={refresh.isRefreshing}
        trailing={refresh.isRefreshing ? REFRESHING_ICON : null}
        onSelect={refresh.onRefresh}
      >
        {t("workspace.git.diff.refresh")}
      </DropdownMenuItem>
    </>
  );
}
