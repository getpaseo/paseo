import {
  useCallback,
  useMemo,
  useState,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import type { PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  Blocks,
  Captions,
  Circle,
  CircleCheck,
  CircleDashed,
  Clock,
  Diff,
  EyeOff,
  Folder,
  GitBranch,
  GitPullRequest,
  Globe,
  Server,
  Settings2,
  Tag,
  Type,
} from "lucide-react-native";
import {
  MenuItem,
  MenuRoot,
  MenuSeparator,
  MenuSubTrigger,
  MenuSurface,
  MenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/menu";
import { HostMenuItem } from "@/components/hosts/host-menu-item";
import { isWeb } from "@/constants/platform";
import { useHosts } from "@/runtime/host-runtime";
import { useSidebarModel } from "@/components/sidebar/sidebar-model";
import { ProjectIconView } from "@/components/project-icon-view";
import { useProjectIcons } from "@/projects/icons";
import { resolveSidebarProjectIconTargets } from "@/utils/sidebar-project-row-model";
import { projectIconPlaceholderLabelFromDisplayName } from "@/utils/project-display-name";
import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { Theme } from "@/styles/theme";
import {
  hasActiveSidebarLabelFilter,
  SIDEBAR_UNLABELLED_LABEL_KEY,
  type SidebarGroupMode,
} from "@/stores/sidebar-view-store";
import { workspaceLabelKey, type WorkspaceLabelColor } from "@getpaseo/protocol/workspace-labels";
import type { WorkspaceTitleSource } from "@/hooks/use-settings";
import { SIDEBAR_CHECKS_DISPLAYS, type SidebarChecksDisplay } from "./checks-display";
import { useSidebarDisplayPreferences, type SidebarTrailingChoice } from "./model";
import { SIDEBAR_ROW_ITEMS, type SidebarRowItem } from "./row-items";
import { useWorkspaceLabelProjection } from "@/workspace-labels";
import { WorkspaceLabelDot } from "@/workspace-labels/swatch";
import { WorkspaceLabelManagerModal } from "@/workspace-labels/manager-modal";
import { PluginIconView } from "@/plugins/icons";
import type { SidebarViewEntry } from "@/plugins/sidebar-view";
import type { PluginWorkspaceRowBadgeItemGroup } from "@/plugins/workspace-row-badge-items";

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const ThemedSettings2 = withUnistyles(Settings2);
/** CI's mark: the subject of the checks row, and the shape the icon-only option leaves behind. */
const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedCircle = withUnistyles(Circle);
const ThemedBlocks = withUnistyles(Blocks);
const ThemedPluginIconView = withUnistyles(PluginIconView);

/** Fits the item's 16pt leading slot with a hair of room, matching the trailing check. */
const OPTION_ICON_SIZE = 14;
const MENU_WIDTH = 232;

/** Plugin sidebar views register no icon, so they share the plugin mark. */
const PLUGIN_SIDEBAR_VIEW_ICON = (
  <ThemedBlocks size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />
);

/**
 * Unlabelled's stand-in for a color dot: the same circle at the same size, hollow.
 *
 * 11 rather than the dot's 10 because lucide draws a `size` box and puts a stroked r=10-of-24
 * circle inside it, so the ring's outer edge lands on the dots' edge at 11 and 1pt short at 10.
 * The glyphs are what have to agree here, not the boxes they are centred in.
 */
const UNLABELLED_MARK = <ThemedCircle size={11} uniProps={mutedIconMapping} />;

type OptionIcon = ComponentType<{
  size: number;
  uniProps: (theme: Theme) => { color: string };
}>;

// Options carry icons; the root rows deliberately do not. The root is four labels with their
// current values, and a column of icons there would be decoration competing with the values.
const GROUPING_ICONS: Record<SidebarGroupMode, OptionIcon> = {
  project: withUnistyles(Folder),
  status: withUnistyles(CircleDashed),
};

const TITLE_SOURCE_ICONS: Record<WorkspaceTitleSource, OptionIcon> = {
  title: withUnistyles(Type),
  branch: withUnistyles(GitBranch),
};

// The same marks these things carry on the workspace row itself, so the menu and the row it
// configures name each item the same way twice.
const ROW_ITEM_ICONS: Record<SidebarRowItem, OptionIcon> = {
  branch: withUnistyles(GitBranch),
  project: withUnistyles(Folder),
  host: withUnistyles(Server),
  changeRequest: withUnistyles(GitPullRequest),
  services: withUnistyles(Globe),
  labels: withUnistyles(Tag),
};

// These mark how much of the row an option spends, not what CI is, so they are the shapes each
// answer produces: a glyph with words beside it, the glyph on its own, nothing.
const CHECKS_DISPLAY_ICONS: Record<SidebarChecksDisplay, OptionIcon> = {
  iconAndText: withUnistyles(Captions),
  icon: ThemedCircleCheck,
  none: withUnistyles(EyeOff),
};

const TRAILING_ICONS: Record<SidebarTrailingChoice, OptionIcon> = {
  diff: withUnistyles(Diff),
  timestamp: withUnistyles(Clock),
};

const GROUPING_MODES: readonly SidebarGroupMode[] = ["project", "status"];
const TITLE_SOURCES: readonly WorkspaceTitleSource[] = ["title", "branch"];
const TRAILING_CHOICES: readonly SidebarTrailingChoice[] = ["diff", "timestamp"];

const GROUPING_LABEL_KEYS: Record<SidebarGroupMode, string> = {
  project: "sidebar.display.grouping.project",
  status: "sidebar.display.grouping.status",
};

const TITLE_SOURCE_LABEL_KEYS: Record<WorkspaceTitleSource, string> = {
  title: "sidebar.display.titleSource.title",
  branch: "sidebar.display.titleSource.branch",
};

const ROW_ITEM_LABEL_KEYS: Record<SidebarRowItem, string> = {
  branch: "sidebar.display.show.branch",
  project: "sidebar.display.show.project",
  host: "sidebar.display.show.host",
  changeRequest: "sidebar.display.show.changeRequest",
  services: "sidebar.display.show.services",
  labels: "sidebar.display.show.labels",
};

const CHECKS_DISPLAY_LABEL_KEYS: Record<SidebarChecksDisplay, string> = {
  iconAndText: "sidebar.display.checks.iconAndText",
  icon: "sidebar.display.checks.icon",
  none: "sidebar.display.checks.none",
};

const TRAILING_LABEL_KEYS: Record<SidebarTrailingChoice, string> = {
  diff: "sidebar.display.show.diff",
  timestamp: "sidebar.display.show.timestamp",
};

/**
 * What the sidebar shows and how it is arranged.
 *
 * The root is one row per decision with its current value; the options live a level down. The
 * shape is deliberate — every option of every decision on one surface is what this menu used to
 * be, and it grew a row for each host on top of that.
 */
export function SidebarDisplayPreferencesMenu(): ReactElement {
  const { t } = useTranslation();
  const preferences = useSidebarDisplayPreferences();
  const hosts = useHosts();
  // `allProjects`, never `projects`: the model's `projects` is already filtered, so a picker fed
  // from it would lose the row that undoes the filter as soon as the filter narrowed to one.
  const { allProjects, resolvedProjectFilters, workspaceSortSupported } = useSidebarModel();
  const { labels } = useWorkspaceLabelProjection();
  const [managerOpen, setManagerOpen] = useState(false);
  const openManager = useCallback(() => setManagerOpen(true), []);
  const closeManager = useCallback(() => setManagerOpen(false), []);

  const triggerStyle = useCallback(
    ({ hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.trigger,
      hovered && styles.triggerHovered,
    ],
    [],
  );

  const isPluginSidebarView = preferences.activeSidebarView !== null;
  const groupingValue =
    preferences.activeSidebarView?.title ?? t(GROUPING_LABEL_KEYS[preferences.grouping]);

  const showSort = !isPluginSidebarView && preferences.grouping === "project";
  const showHostFilter = !isPluginSidebarView && hosts.length > 1;
  // One project is the whole sidebar, so filtering to it is a no-op with a menu row attached.
  const showProjectFilter = !isPluginSidebarView && allProjects.length > 1;
  // Nothing to filter by means no row at all. The active-filter half is not redundant: the merged
  // catalog only counts hosts that are online, so a host dropping off would otherwise take away
  // the only way back to a filter that is still hiding workspaces.
  const showLabelFilter =
    !isPluginSidebarView &&
    (labels.length > 0 || hasActiveSidebarLabelFilter(preferences.labelFilter));

  const pages = useMemo<MenuPageDefinition[]>(() => {
    const definitions: MenuPageDefinition[] = [
      {
        id: "grouping",
        title: t("sidebar.display.grouping.label"),
        content: <GroupingPage preferences={preferences} />,
      },
    ];

    if (!isPluginSidebarView) {
      definitions.push(
        {
          id: "titleSource",
          title: t("sidebar.display.titleSource.label"),
          content: (
            <OptionList
              values={TITLE_SOURCES}
              icons={TITLE_SOURCE_ICONS}
              labelKeys={TITLE_SOURCE_LABEL_KEYS}
              selectedValue={preferences.titleSource}
              onSelect={preferences.setTitleSource}
              testIDPrefix="sidebar-workspace-title-source"
            />
          ),
        },
        {
          id: "show",
          title: t("sidebar.display.show.label"),
          content: <ShowPage preferences={preferences} />,
        },
        {
          id: "checks",
          title: t("sidebar.display.show.checks"),
          content: (
            <OptionList
              values={SIDEBAR_CHECKS_DISPLAYS}
              icons={CHECKS_DISPLAY_ICONS}
              labelKeys={CHECKS_DISPLAY_LABEL_KEYS}
              selectedValue={preferences.checksDisplay}
              onSelect={preferences.setChecksDisplay}
              testIDPrefix="sidebar-checks-display"
            />
          ),
        },
      );
    }

    if (showSort) {
      definitions.push({
        id: "sort",
        title: t("sidebar.display.sort.label"),
        content: (
          <SortPage preferences={preferences} automaticSortSupported={workspaceSortSupported} />
        ),
      });
    }

    if (showHostFilter) {
      definitions.push({
        id: "hostFilter",
        title: t("sidebar.display.hostFilter.label"),
        content: <HostFilterPage preferences={preferences} hosts={hosts} />,
      });
    }
    if (showProjectFilter) {
      definitions.push({
        id: "projectFilter",
        title: t("sidebar.display.projectFilter.label"),
        content: (
          <ProjectFilterPage
            projects={allProjects}
            resolvedProjectFilters={resolvedProjectFilters}
            preferences={preferences}
          />
        ),
      });
    }
    if (showLabelFilter) {
      definitions.push({
        id: "labelFilter",
        title: t("workspaceLabels.title"),
        content: (
          <LabelFilterPage labels={labels} preferences={preferences} onManage={openManager} />
        ),
      });
    }
    return definitions;
  }, [
    t,
    preferences,
    isPluginSidebarView,
    showSort,
    workspaceSortSupported,
    hosts,
    showHostFilter,
    showProjectFilter,
    allProjects,
    resolvedProjectFilters,
    showLabelFilter,
    labels,
    openManager,
  ]);

  return (
    <>
      <MenuRoot compactMode="sheet">
        <MenuTrigger
          style={triggerStyle}
          accessibilityRole={isWeb ? undefined : "button"}
          accessibilityLabel={t("sidebar.display.trigger")}
          testID="sidebar-display-preferences-menu"
        >
          <ThemedSettings2 size={14} uniProps={mutedIconMapping} />
        </MenuTrigger>
        {/* Host, project, and label pages grow with the host's data, so the popover has to
            scroll once they outgrow the window. A sheet already scrolls; without this the wide
            presentation clipped every row past the bottom edge. */}
        <MenuSurface
          align="end"
          width={MENU_WIDTH}
          scrollable
          pages={pages}
          sheetTitle={t("sidebar.display.heading")}
          testID="sidebar-display-preferences-content"
        >
          <MenuSubTrigger id="grouping" value={groupingValue} testID="sidebar-display-grouping">
            {t("sidebar.display.grouping.label")}
          </MenuSubTrigger>
          {showSort ? (
            <MenuSubTrigger
              id="sort"
              value={
                workspaceSortSupported || preferences.workspaceSort === "manual"
                  ? t(`sidebar.display.sort.${preferences.workspaceSort}`)
                  : undefined
              }
            >
              {t("sidebar.display.sort.label")}
            </MenuSubTrigger>
          ) : null}
          {!isPluginSidebarView ? (
            <>
              <MenuSubTrigger
                id="titleSource"
                value={t(TITLE_SOURCE_LABEL_KEYS[preferences.titleSource])}
                testID="sidebar-display-title-source"
              >
                {t("sidebar.display.titleSource.label")}
              </MenuSubTrigger>
              <MenuSubTrigger id="show" testID="sidebar-display-show">
                {t("sidebar.display.show.label")}
              </MenuSubTrigger>
            </>
          ) : null}
          {showHostFilter ? (
            <>
              <MenuSeparator />
              {/* A filtered sidebar looks like workspaces went missing, so the branch says so
                from the root rather than making you open it to find out. */}
              <MenuSubTrigger
                id="hostFilter"
                indicator={preferences.hostFilters.length > 0}
                testID="sidebar-display-host-filter"
              >
                {t("sidebar.display.hostFilter.label")}
              </MenuSubTrigger>
            </>
          ) : null}
          {showProjectFilter ? (
            <>
              {/* Host and Project narrow the same list, so they read as one block. The separator
                belongs above whichever of the two is showing first — with a single host there is
                no Host row and Project is what has to carry it. */}
              {showHostFilter ? null : <MenuSeparator />}
              <MenuSubTrigger
                id="projectFilter"
                indicator={resolvedProjectFilters.length > 0}
                testID="sidebar-display-project-filter"
              >
                {t("sidebar.display.projectFilter.label")}
              </MenuSubTrigger>
            </>
          ) : null}
          {showLabelFilter ? (
            <>
              <MenuSeparator />
              <MenuSubTrigger
                id="labelFilter"
                indicator={hasActiveSidebarLabelFilter(preferences.labelFilter)}
                testID="sidebar-display-label-filter"
              >
                {t("workspaceLabels.title")}
              </MenuSubTrigger>
            </>
          ) : null}
          <MenuSeparator />
          <MenuItem
            selected={preferences.showBackground}
            closeOnSelect={false}
            onSelect={preferences.toggleBackground}
          >
            {t("sidebar.display.showBackground")}
          </MenuItem>
        </MenuSurface>
      </MenuRoot>
      <WorkspaceLabelManagerModal visible={managerOpen} onClose={closeManager} />
    </>
  );
}

/** Built-in grouping modes plus any plugin-contributed sidebar views. */
function GroupingPage({ preferences }: { preferences: Preferences }): ReactElement {
  const { t } = useTranslation();
  const activePluginViewId = preferences.activeSidebarView?.id ?? null;

  return (
    <>
      {GROUPING_MODES.map((mode) => (
        <OptionItem
          key={mode}
          value={mode}
          icon={GROUPING_ICONS[mode]}
          label={t(GROUPING_LABEL_KEYS[mode])}
          selected={activePluginViewId === null && mode === preferences.grouping}
          disabled={preferences.sidebarViewPending}
          onSelect={preferences.setGrouping}
          testID={`sidebar-grouping-${mode}`}
        />
      ))}
      {preferences.pluginSidebarViews.length > 0 ? (
        <MenuSeparator testID="sidebar-grouping-plugin-views-separator" />
      ) : null}
      {preferences.pluginSidebarViews.map((view) => (
        <PluginSidebarViewOption
          key={view.id}
          view={view}
          selected={view.id === activePluginViewId}
          disabled={preferences.sidebarViewPending}
          onSelect={preferences.selectSidebarView}
        />
      ))}
    </>
  );
}

function PluginSidebarViewOption({
  view,
  selected,
  disabled,
  onSelect,
}: {
  view: SidebarViewEntry;
  selected: boolean;
  disabled?: boolean;
  onSelect: (viewId: string) => void;
}): ReactElement {
  const handleSelect = useCallback(() => onSelect(view.id), [onSelect, view.id]);
  return (
    <MenuItem
      selected={selected}
      disabled={disabled}
      leading={PLUGIN_SIDEBAR_VIEW_ICON}
      onSelect={handleSelect}
      testID={`sidebar-grouping-plugin-${view.plugin.id}-${view.view.id}`}
    >
      {view.title}
    </MenuItem>
  );
}

function SortPage({
  preferences,
  automaticSortSupported,
}: {
  preferences: Preferences;
  automaticSortSupported: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const { setWorkspaceSort } = preferences;
  const selectManual = useCallback(() => setWorkspaceSort("manual"), [setWorkspaceSort]);
  const selectCreated = useCallback(() => setWorkspaceSort("created"), [setWorkspaceSort]);
  const selectLastPrompt = useCallback(() => setWorkspaceSort("lastPrompt"), [setWorkspaceSort]);
  return (
    <>
      <MenuItem selected={preferences.workspaceSort === "manual"} onSelect={selectManual}>
        {t("sidebar.display.sort.manual")}
      </MenuItem>
      {automaticSortSupported ? (
        <>
          <MenuItem selected={preferences.workspaceSort === "created"} onSelect={selectCreated}>
            {t("sidebar.display.sort.created")}
          </MenuItem>
          <MenuItem
            selected={preferences.workspaceSort === "lastPrompt"}
            onSelect={selectLastPrompt}
          >
            {t("sidebar.display.sort.lastPrompt")}
          </MenuItem>
        </>
      ) : (
        <MenuItem disabled>{t("sidebar.display.sort.updateHost")}</MenuItem>
      )}
    </>
  );
}

/**
 * Every label you could filter by, wherever it lives, one row each.
 *
 * The catalog is the merged cross-host one on purpose: a workspace row draws its label in its own
 * host's color because it would otherwise lie, but this page is the whole set of things to filter
 * on and a per-host split would only make you visit it twice.
 *
 * Clear is absent rather than disabled when it has nothing to act on.
 */
function LabelFilterPage({
  labels,
  preferences,
  onManage,
}: {
  labels: ReturnType<typeof useWorkspaceLabelProjection>["labels"];
  preferences: Preferences;
  onManage: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const selected = preferences.labelFilter.labels;
  return (
    <>
      {labels.map((label) => (
        <LabelFilterItem
          key={workspaceLabelKey(label.name)}
          name={label.name}
          label={label.name}
          color={label.color}
          selected={selected.includes(workspaceLabelKey(label.name))}
          onToggle={preferences.toggleLabelFilter}
          testID={`sidebar-label-filter-option-${label.name}`}
        />
      ))}
      <LabelFilterItem
        name={SIDEBAR_UNLABELLED_LABEL_KEY}
        label={t("workspaceLabels.unlabelled")}
        color={null}
        selected={selected.includes(SIDEBAR_UNLABELLED_LABEL_KEY)}
        onToggle={preferences.toggleLabelFilter}
        testID="sidebar-label-filter-option-unlabelled"
      />
      {hasActiveSidebarLabelFilter(preferences.labelFilter) ? (
        <>
          <MenuSeparator />
          <MenuItem
            closeOnSelect={false}
            onSelect={preferences.clearLabelFilter}
            testID="sidebar-label-filter-clear"
          >
            {t("workspaceLabels.filter.clear")}
          </MenuItem>
        </>
      ) : null}
      <MenuSeparator />
      <MenuItem onSelect={onManage} testID="sidebar-label-manage">
        {t("workspaceLabels.manage.open")}
      </MenuItem>
    </>
  );
}

/**
 * One label: its colour leading, its name, and the engine's own check when it is filtered on.
 *
 * The same row the host filter uses, because it is the same question — one press in, one press
 * out, several at once. Four attempts at giving exclusion a shape in this row are in the branch
 * history; each bought a new awkwardness, because two controls in one 232pt menu row is a lot of
 * machinery for a filter nobody asked to invert.
 */
function LabelFilterItem({
  name,
  label,
  color,
  selected,
  onToggle,
  testID,
}: {
  /** The filter key this row acts on. Empty for Unlabelled — see `SIDEBAR_UNLABELLED_LABEL_KEY`. */
  name: string;
  label: string;
  /** `null` is Unlabelled, the one row with no color to stand for. */
  color: WorkspaceLabelColor | null;
  selected: boolean;
  onToggle: (name: string) => void;
  testID: string;
}): ReactElement {
  const handleSelect = useCallback(() => onToggle(name), [name, onToggle]);
  const leading = useMemo(
    () => (color ? <WorkspaceLabelDot color={color} /> : UNLABELLED_MARK),
    [color],
  );

  return (
    <MenuItem
      selected={selected}
      leading={leading}
      closeOnSelect={false}
      onSelect={handleSelect}
      testID={testID}
    >
      {label}
    </MenuItem>
  );
}

type Preferences = ReturnType<typeof useSidebarDisplayPreferences>;

/** One option row: its mark on the left, its label, and a check when it is the chosen one. */
function OptionItem<Value extends string>({
  value,
  icon: Icon,
  label,
  selected,
  disabled,
  closeOnSelect = true,
  onSelect,
  testID,
}: {
  value: Value;
  icon: OptionIcon;
  label: string;
  selected: boolean;
  disabled?: boolean;
  closeOnSelect?: boolean;
  onSelect: (value: Value) => void;
  testID: string;
}): ReactElement {
  const handleSelect = useCallback(() => onSelect(value), [onSelect, value]);
  const leading = useMemo(
    () => <Icon size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
    [Icon],
  );
  return (
    <MenuItem
      selected={selected}
      disabled={disabled}
      leading={leading}
      closeOnSelect={closeOnSelect}
      onSelect={handleSelect}
      testID={testID}
    >
      {label}
    </MenuItem>
  );
}

/** A page of mutually exclusive options — pick one and the menu closes. */
function OptionList<Value extends string>({
  values,
  icons,
  labelKeys,
  selectedValue,
  onSelect,
  testIDPrefix,
}: {
  values: readonly Value[];
  icons: Record<Value, OptionIcon>;
  labelKeys: Record<Value, string>;
  selectedValue: Value;
  onSelect: (value: Value) => void;
  testIDPrefix: string;
}): ReactNode {
  const { t } = useTranslation();
  return values.map((value) => (
    <OptionItem
      key={value}
      value={value}
      icon={icons[value]}
      label={t(labelKeys[value])}
      selected={value === selectedValue}
      onSelect={onSelect}
      testID={`${testIDPrefix}-${value}`}
    />
  ));
}

/**
 * Three groups: Paseo's own row items, plugin badge items, then the one thing the slot to the
 * right of the title holds. Picking the trailing choice already showing empties the slot and
 * gives the width back to the title.
 *
 * CI is the one item above the separator with three answers rather than two, so it opens a page
 * instead of ticking, and it goes last: a row that navigates does not belong in the middle of a
 * column you are running down with your eyes ticking things on and off.
 */
function ShowPage({ preferences }: { preferences: Preferences }): ReactElement {
  const { t } = useTranslation();
  return (
    <>
      {SIDEBAR_ROW_ITEMS.map((item) => (
        <OptionItem
          key={item}
          value={item}
          icon={ROW_ITEM_ICONS[item]}
          label={t(ROW_ITEM_LABEL_KEYS[item])}
          selected={preferences.rowItems[item]}
          closeOnSelect={false}
          onSelect={preferences.toggleRowItem}
          testID={`sidebar-row-item-${item}`}
        />
      ))}
      <ChecksSubTrigger />
      {preferences.pluginRowBadgeItems.length > 0 ? (
        <MenuSeparator testID="sidebar-plugin-row-badge-items-separator" />
      ) : null}
      {preferences.pluginRowBadgeItems.map((item) => (
        <PluginRowBadgeItemOption key={item.key} item={item} preferences={preferences} />
      ))}
      <MenuSeparator />
      {TRAILING_CHOICES.map((choice) => (
        <OptionItem
          key={choice}
          value={choice}
          icon={TRAILING_ICONS[choice]}
          label={t(TRAILING_LABEL_KEYS[choice])}
          selected={preferences.trailing === choice}
          closeOnSelect={false}
          onSelect={preferences.toggleTrailing}
          testID={`sidebar-workspace-trailing-${choice}`}
        />
      ))}
    </>
  );
}

/** A plugin's workspace row badge item, toggled like the row's own. */
function PluginRowBadgeItemOption({
  item,
  preferences,
}: {
  item: PluginWorkspaceRowBadgeItemGroup;
  preferences: Preferences;
}): ReactElement {
  const handleSelect = useCallback(
    () => preferences.togglePluginRowBadgeItem(item.key),
    [item.key, preferences],
  );
  const leading = useMemo(
    () => (
      <ThemedPluginIconView icon={item.icon} size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />
    ),
    [item.icon],
  );
  return (
    <MenuItem
      selected={preferences.isPluginRowBadgeItemVisible(item.key)}
      leading={leading}
      closeOnSelect={false}
      onSelect={handleSelect}
      testID={`sidebar-row-badge-item-plugin-${item.pluginId}-${item.itemId}`}
    >
      {item.title}
    </MenuItem>
  );
}

/**
 * No value on the row, only the chevron. The three answers are all long enough that the value
 * fills the row and stops reading as an answer sitting at the right edge — it turns into a second
 * line of label. The chevron alone says there is a decision in here, and the page says what it is.
 */
function ChecksSubTrigger(): ReactElement {
  const { t } = useTranslation();
  const leading = useMemo(
    () => <ThemedCircleCheck size={OPTION_ICON_SIZE} uniProps={mutedIconMapping} />,
    [],
  );
  return (
    <MenuSubTrigger id="checks" leading={leading} testID="sidebar-display-checks">
      {t("sidebar.display.show.checks")}
    </MenuSubTrigger>
  );
}

/**
 * Every project the sidebar could show, one row each.
 *
 * A workspace belongs to exactly one project, so this is a plain allowlist — the same shape as the
 * host page, and deliberately not the label page's tri-state.
 *
 * Selection reads `resolvedProjectFilters`, not the stored list. A stored key whose project is not
 * currently visible filters nothing, so showing it as checked here would contradict the sidebar.
 */
function ProjectFilterPage({
  projects,
  resolvedProjectFilters,
  preferences,
}: {
  projects: readonly SidebarProjectEntry[];
  resolvedProjectFilters: readonly string[];
  preferences: Preferences;
}): ReactElement {
  const { t } = useTranslation();
  const iconTargets = useMemo(() => resolveSidebarProjectIconTargets(projects), [projects]);
  // Shares TanStack's cache with the sidebar's own call, so this subscribes rather than refetches.
  const iconByProjectViewKey = useProjectIcons({ projects: iconTargets });

  return (
    <>
      <MenuItem
        selected={resolvedProjectFilters.length === 0}
        closeOnSelect={false}
        onSelect={preferences.clearProjectFilters}
        testID="sidebar-project-filter-all"
      >
        {t("sidebar.display.projectFilter.all")}
      </MenuItem>
      {projects.map((project) => (
        <ProjectFilterItem
          key={project.viewKey}
          viewKey={project.viewKey}
          label={project.projectName}
          iconDataUri={iconByProjectViewKey.get(project.viewKey) ?? null}
          selected={resolvedProjectFilters.includes(project.viewKey)}
          onToggle={preferences.toggleProjectFilter}
        />
      ))}
    </>
  );
}

function ProjectFilterItem({
  viewKey,
  label,
  iconDataUri,
  selected,
  onToggle,
}: {
  viewKey: string;
  label: string;
  iconDataUri: string | null;
  selected: boolean;
  onToggle: (viewKey: string) => void;
}): ReactElement {
  const handleSelect = useCallback(() => onToggle(viewKey), [viewKey, onToggle]);
  const leading = useMemo(
    () => (
      <ProjectIconView
        iconDataUri={iconDataUri}
        initial={projectIconPlaceholderLabelFromDisplayName(label).charAt(0).toUpperCase()}
        projectViewKey={viewKey}
        size={OPTION_ICON_SIZE}
        textStyle={styles.projectIconText}
      />
    ),
    [iconDataUri, label, viewKey],
  );

  return (
    <MenuItem
      selected={selected}
      leading={leading}
      closeOnSelect={false}
      onSelect={handleSelect}
      testID={`sidebar-project-filter-${viewKey}`}
    >
      {label}
    </MenuItem>
  );
}

function HostFilterPage({
  preferences,
  hosts,
}: {
  preferences: Preferences;
  hosts: ReturnType<typeof useHosts>;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <>
      <MenuItem
        selected={preferences.hostFilters.length === 0}
        closeOnSelect={false}
        onSelect={preferences.clearHostFilters}
        testID="sidebar-host-filter-all"
      >
        {t("sidebar.display.hostFilter.all")}
      </MenuItem>
      {hosts.map((host) => (
        <HostMenuItem
          key={host.serverId}
          serverId={host.serverId}
          label={host.label?.trim() || host.serverId}
          selected={preferences.hostFilters.includes(host.serverId)}
          onSelect={preferences.toggleHostFilter}
          closeOnSelect={false}
          testID={`sidebar-host-filter-${host.serverId}`}
          statusTestID={`sidebar-host-filter-status-${host.serverId}`}
        />
      ))}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
  },
  triggerHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  // The icon sits in a 14pt menu slot, so the fallback initial is sized down to match rather
  // than reusing the sidebar row's 16pt figure.
  projectIconText: {
    fontSize: 8,
  },
}));
