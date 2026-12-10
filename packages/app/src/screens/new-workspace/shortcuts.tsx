import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  StyleSheet as RNStyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Animated, {
  createAnimatedComponent,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import Plus from "lucide-react-native/icons/plus";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { CONTROL_HEIGHTS, mapLayout, resolveLayoutValue } from "@/components/ui/control-geometry";
import { ScrollView } from "@/components/ui/scroll-view";
import { SearchField } from "@/components/ui/search-field";
import { Shortcut } from "@/components/ui/shortcut";
import { EdgeFade } from "@/components/ui/edge-fade";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { useActionHandler } from "@/actions";
import { isWeb } from "@/constants/platform";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { hasActiveOverlay, useHardwareKeyboardPresent, useShortcutKeys } from "@/keyboard";
import { useSettingsCoversWorkspace } from "@/navigation/settings-presentation/covers-workspace";
import { getHostProjectSourceDirectory, type HostProjectListItem } from "@/projects/host-projects";
import type { DraftAgentControlsProps } from "@/composer/agent-controls";
import {
  useAgentProfilePicker,
  useAgentProfiles,
  matchingAgentProfileId,
  type AgentProfileApplyTarget,
  type AgentProfileConfiguration,
} from "@/agent-profiles";
import { useSessionStore } from "@/stores/session-store";
import { useIsCompactFormFactor } from "@/constants/layout";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import type { HostProfile } from "@/types/host-connection";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import { projectOptionId } from "./project-picker";
import {
  buildProjectShortcutLabels,
  filterWorkspaceShortcutProjects,
  selectRecentWorkspaceProjects,
} from "./project-selection";
import {
  ShortcutListbox,
  ShortcutOption,
  type ShortcutListboxHandle,
  type ShortcutListboxOption,
} from "./shortcut-listbox";
import type { IsolationChoice, NewWorkspaceFormProps } from "./form";
import { ProjectIcon } from "./form/icons";
import { ImportSessionButton } from "./import-session-button";

const ProjectScrollView = createAnimatedComponent(ScrollView);
const EMPTY_OPTIONS: readonly ShortcutListboxOption<string>[] = [];
const PROJECT_LIST_VERTICAL_INSET = 4;
const PROJECT_FADE_HEIGHT = 24;
// Plain React Native positioning on Reanimated Animated.View avoids two native writers
// (Unistyles + Reanimated) colliding on theme change; see docs/unistyles.md.
const projectFadePosition = RNStyleSheet.create({
  container: { position: "absolute", bottom: 0, left: 0, right: 0, height: PROJECT_FADE_HEIGHT },
});
const TABBABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
// Panel vertical padding (8 + 16) + panel gap (12) + card borders (2)
// + projectBand padding (24) + projectBand gap (8) + projectBand top border (1) + 1px subpixel cushion.
const SETUP_VERTICAL_CHROME = 72;
const FALLBACK_FIXED_HEIGHT = 380;

function noopSelect() {}

function asHtmlElement(value: unknown): HTMLElement | null {
  return typeof HTMLElement !== "undefined" && value instanceof HTMLElement ? value : null;
}

function focusHtmlElement(value: unknown): boolean {
  const element = asHtmlElement(value);
  if (!element) return false;
  element.focus();
  return document.activeElement === element;
}

function focusNextFocusableAfter(container: HTMLElement): boolean {
  const candidates = Array.from(document.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR));
  for (const candidate of candidates) {
    if (container.contains(candidate)) continue;
    const position = container.compareDocumentPosition(candidate);
    if ((position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && candidate.tabIndex >= 0) {
      candidate.focus();
      if (document.activeElement === candidate) return true;
    }
  }
  return false;
}

function resetScrollTop(target: unknown): void {
  if (!target || typeof target !== "object") return;
  if (typeof HTMLElement !== "undefined" && target instanceof HTMLElement) {
    target.scrollTop = 0;
    return;
  }
  const scrollTo = Reflect.get(target, "scrollTo");
  if (typeof scrollTo === "function") {
    scrollTo.call(target, { y: 0, animated: false });
  }
}

export interface NewWorkspaceShortcutsHandle {
  focusProjectFilter: () => void;
}

interface NewWorkspaceShortcutsProps extends Pick<
  NewWorkspaceFormProps,
  "project" | "host" | "isolation" | "isPending"
> {
  isShortcutsActive: boolean;
  /** Visible height above the composer; caps the Projects box before scrolling the whole panel. */
  availableHeight?: number;
  launchControl?: ReactElement;
  isolationDetailControl?: ReactElement | null;
  pluginItems?: ReactNode;
  onImportSession?: () => void;
  agentControls: DraftAgentControlsProps | undefined;
  agentConfiguration: AgentProfileConfiguration | null;
  profilesDisabled: boolean;
}

function HostShortcutOption({
  item,
  selected,
  disabled,
}: {
  item: HostProfile;
  selected: boolean;
  disabled: boolean;
}) {
  const icon = useMemo(
    () => (
      <HostStatusIcon
        serverId={item.serverId}
        size="sm"
        backdrop={selected ? "surface3" : "surface1"}
      />
    ),
    [item.serverId, selected],
  );
  return (
    <ShortcutOption
      value={item.serverId}
      disabled={disabled}
      icon={icon}
      testID={`new-workspace-shortcut-host:${item.serverId}`}
    >
      {item.label}
    </ShortcutOption>
  );
}

interface ProjectShortcutsHandle {
  focusFilter: () => void;
  focusAddProject: () => boolean;
}

const ProjectShortcuts = forwardRef<
  ProjectShortcutsHandle,
  Pick<NewWorkspaceFormProps, "project" | "host" | "isPending"> & {
    isShortcutsActive: boolean;
    isCompact: boolean;
    maxViewportHeight?: number;
    onHeaderLayout?: (event: LayoutChangeEvent) => void;
    onTabAfterAddProject?: () => boolean;
  }
>(function ProjectShortcuts(
  {
    project,
    host,
    isPending,
    isShortcutsActive,
    isCompact,
    maxViewportHeight,
    onHeaderLayout,
    onTabAfterAddProject,
  },
  ref,
) {
  const { t } = useTranslation();
  const coveredBySettings = useSettingsCoversWorkspace();
  const [query, setQuery] = useState("");
  const [projectBandElement, setProjectBandElement] = useState<HTMLElement | null>(null);
  const filterInputRef = useRef<EditingTextInputHandle>(null);
  const deferredFocusFrameRef = useRef<number | null>(null);
  const addProjectButtonRef = useRef<View>(null);
  const projectScrollRef = useRef<ComponentRef<typeof ProjectScrollView>>(null);
  const listboxRef = useRef<ShortcutListboxHandle>(null);
  const onTabAfterAddProjectRef = useRef(onTabAfterAddProject);
  onTabAfterAddProjectRef.current = onTabAfterAddProject;

  const workspaces = useSessionStore(
    (state) => state.sessions[project.selectedServerId]?.workspaces,
  );
  const allProjects = useMemo(() => {
    const list = Array.from(project.projectByOptionId.values());
    if (
      project.selectedProject &&
      !project.projectByOptionId.has(projectOptionId(project.selectedProject.viewKey))
    ) {
      list.unshift(project.selectedProject);
    }
    return list;
  }, [project.projectByOptionId, project.selectedProject]);
  const recentProjects = useMemo(
    () =>
      selectRecentWorkspaceProjects({
        projects: allProjects,
        serverId: project.selectedServerId,
        workspaces: workspaces?.values() ?? [],
      }),
    [allProjects, project.selectedServerId, workspaces],
  );
  const projectLabels = useMemo(
    () =>
      buildProjectShortcutLabels({
        projects: recentProjects,
        serverId: project.selectedServerId,
      }),
    [project.selectedServerId, recentProjects],
  );
  const visibleProjects = useMemo(
    () =>
      filterWorkspaceShortcutProjects({
        projects: recentProjects,
        serverId: project.selectedServerId,
        query,
      }),
    [project.selectedServerId, query, recentProjects],
  );
  const listboxOptions = useMemo<ShortcutListboxOption<string>[]>(
    () =>
      visibleProjects.map((item) => ({
        value: projectOptionId(item.viewKey),
        disabled: isPending,
      })),
    [isPending, visibleProjects],
  );

  const offset = useSharedValue(0);
  const viewportHeight = useSharedValue(0);
  const contentHeight = useSharedValue(0);
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      if (height > 0) viewportHeight.value = height;
    },
    [viewportHeight],
  );
  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      contentHeight.value = height;
    },
    [contentHeight],
  );
  const handleContentLayout = useCallback(
    (event: LayoutChangeEvent) => {
      contentHeight.value = event.nativeEvent.layout.height;
    },
    [contentHeight],
  );
  const handleScroll = useAnimatedScrollHandler((event) => {
    offset.value = event.contentOffset.y;
    viewportHeight.value = event.layoutMeasurement.height;
    contentHeight.value = event.contentSize.height;
  });
  const fadeStyle = useAnimatedStyle(() => ({
    opacity: Number(offset.value + viewportHeight.value < contentHeight.value - 1),
  }));

  useEffect(() => {
    offset.value = 0;
    resetScrollTop(projectScrollRef.current);
  }, [offset, project.selectedServerId, query]);

  const applyFilterFocus = useCallback(() => {
    const input = filterInputRef.current;
    if (!input) return;
    input.focus();
    const text = input.getText();
    if (text.length > 0) {
      input.replaceText(text, { start: 0, end: text.length });
    }
  }, []);

  const focusFilterInput = useCallback(() => {
    if (!hasActiveOverlay()) {
      applyFilterFocus();
      return;
    }
    // Command Center dispatches rows right after `setOpen(false)` while its overlay focus
    // trap is still closing; wait a frame so teardown and focus restore finish first.
    if (typeof requestAnimationFrame === "function") {
      if (deferredFocusFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(deferredFocusFrameRef.current);
      }
      deferredFocusFrameRef.current = requestAnimationFrame(() => {
        deferredFocusFrameRef.current = null;
        if (!hasActiveOverlay()) applyFilterFocus();
      });
      return;
    }
    queueMicrotask(() => {
      if (!hasActiveOverlay()) applyFilterFocus();
    });
  }, [applyFilterFocus]);

  useEffect(
    () => () => {
      if (deferredFocusFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(deferredFocusFrameRef.current);
      }
    },
    [],
  );

  const setProjectBandRef = useCallback((node: View | null) => {
    setProjectBandElement(asHtmlElement(node));
  }, []);

  const focusAddProjectButton = useCallback(() => {
    return focusHtmlElement(addProjectButtonRef.current);
  }, []);

  useImperativeHandle(
    ref,
    () => ({ focusFilter: focusFilterInput, focusAddProject: focusAddProjectButton }),
    [focusAddProjectButton, focusFilterInput],
  );

  // Keep the 1-Tab filter flow (Filter projects -> Projects list -> Add project -> Isolation)
  // while keeping Add project in the top-right header visually.
  useEffect(() => {
    if (!isWeb || !projectBandElement) return;
    const bandContainer = projectBandElement;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Tab" || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isImeComposingKeyboardEvent(event)) return;
      const target = event.target;
      const filterNode = asHtmlElement(filterInputRef.current?.getNativeRef());
      const addButton = asHtmlElement(addProjectButtonRef.current);

      if (!event.shiftKey && filterNode && target === filterNode) {
        if (listboxRef.current?.focusOption()) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      if (addButton && target === addButton) {
        if (event.shiftKey) {
          if (listboxRef.current?.focusOption()) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }
        if (onTabAfterAddProjectRef.current?.() || focusNextFocusableAfter(bandContainer)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
    }
    bandContainer.addEventListener("keydown", onKeyDown, true);
    return () => bandContainer.removeEventListener("keydown", onKeyDown, true);
  }, [projectBandElement]);

  useActionHandler("paseo/workspace.project.filter", focusFilterInput, {
    enabled: isShortcutsActive && !coveredBySettings && !isPending,
  });

  const handleFilterClear = useCallback(() => {
    setQuery("");
    filterInputRef.current?.focus();
  }, []);

  const handleFilterKeyPress = useCallback(
    (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      const native = event.nativeEvent as TextInputKeyPressEventData & {
        isComposing?: boolean;
        keyCode?: number;
      };
      if (isImeComposingKeyboardEvent(native) || native.key !== "Enter") return;
      const firstMatch = visibleProjects[0];
      if (!query.trim() || !firstMatch || isPending) return;
      event.preventDefault();
      const firstId = projectOptionId(firstMatch.viewKey);
      project.onSelect(firstId);
      listboxRef.current?.focusOption(firstId);
    },
    [isPending, project, query, visibleProjects],
  );

  const handleListboxEscape = useCallback(() => {
    if (query.length === 0) return false;
    setQuery("");
    return true;
  }, [query.length]);

  const handleListboxTab = useCallback(
    (direction: "forward" | "backward") => {
      if (direction === "forward") {
        return focusAddProjectButton();
      }
      filterInputRef.current?.focus();
      return true;
    },
    [focusAddProjectButton],
  );

  const projectViewportStyle = useMemo(
    () =>
      maxViewportHeight !== undefined
        ? [styles.projectViewport, inlineUnistylesStyle({ maxHeight: maxViewportHeight })]
        : styles.projectViewport,
    [maxViewportHeight],
  );
  const projectScrollStyle = useMemo(
    () =>
      maxViewportHeight !== undefined
        ? [styles.projectScroll, inlineUnistylesStyle({ maxHeight: maxViewportHeight })]
        : styles.projectScroll,
    [maxViewportHeight],
  );

  const hardwareKeyboardPresent = useHardwareKeyboardPresent();
  const filterShortcutChord = useShortcutKeys("paseo/workspace.project.filter");
  const shortcutHint = useMemo(
    () =>
      query.length === 0 && hardwareKeyboardPresent && filterShortcutChord ? (
        <View style={styles.filterShortcutSlot} pointerEvents="none">
          <Shortcut chord={filterShortcutChord} />
        </View>
      ) : undefined,
    [filterShortcutChord, hardwareKeyboardPresent, query.length],
  );

  const hostLabel =
    host.allHosts.find((item) => item.serverId === host.selectedServerId)?.label ??
    host.selectedServerId;
  const projectLabel = t("newWorkspace.fields.project");
  const addProjectLabel = t("sidebar.actions.addProject");
  const isEmptyMatch = query.trim().length > 0 && visibleProjects.length === 0;

  return (
    <View
      ref={setProjectBandRef}
      style={styles.projectBand}
      testID="new-workspace-project-shortcuts"
    >
      <View style={styles.projectHeader} onLayout={onHeaderLayout}>
        <Text style={styles.label}>{projectLabel}</Text>
        <View style={styles.projectHeaderActions}>
          <SearchField
            ref={filterInputRef}
            size="sm"
            appearance="outlined"
            clearOnEscape
            value={query}
            onChangeText={setQuery}
            onClear={handleFilterClear}
            onKeyPress={handleFilterKeyPress}
            disabled={isPending}
            trailing={shortcutHint}
            frameStyle={styles.projectFilterField}
            placeholder={t("newWorkspace.projectFilter.placeholder")}
            clearAccessibilityLabel={t("newWorkspace.projectFilter.clear")}
            testID="new-workspace-project-filter-input"
            clearTestID="new-workspace-project-filter-clear"
          />
          <Button
            ref={addProjectButtonRef}
            size="sm"
            variant="ghost"
            leftIcon={Plus}
            onPress={project.onAddProject}
            disabled={isPending}
            accessibilityLabel={addProjectLabel}
            style={styles.actionPill}
            testID="new-workspace-add-project"
          >
            {isCompact ? null : addProjectLabel}
          </Button>
        </View>
      </View>
      <View style={projectViewportStyle}>
        <ProjectScrollView
          ref={projectScrollRef}
          style={projectScrollStyle}
          tabIndex={isWeb ? -1 : undefined}
          onLayout={handleLayout}
          onContentSizeChange={handleContentSizeChange}
          onScroll={handleScroll}
          scrollEventThrottle={16}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          testID="new-workspace-project-shortcuts-scroll"
        >
          {isEmptyMatch ? (
            <View
              onLayout={handleContentLayout}
              style={styles.emptyProjects}
              testID="new-workspace-project-shortcuts-empty"
            >
              <Text style={styles.emptyProjectsText}>{t("newWorkspace.projectFilter.empty")}</Text>
            </View>
          ) : (
            <ShortcutListbox
              ref={listboxRef}
              label={projectLabel}
              options={listboxOptions}
              selectedValue={project.selectedOptionId || null}
              onSelect={project.onSelect}
              onEscape={handleListboxEscape}
              onTab={handleListboxTab}
              onLayout={handleContentLayout}
              scrollRef={projectScrollRef}
            >
              {visibleProjects.map((item) => (
                <ProjectShortcut
                  key={item.viewKey}
                  item={item}
                  label={projectLabels.get(item.viewKey) ?? item.projectName}
                  project={project}
                  hostLabel={hostLabel}
                  isPending={isPending}
                />
              ))}
            </ShortcutListbox>
          )}
        </ProjectScrollView>
        <Animated.View
          style={[projectFadePosition.container, fadeStyle]}
          pointerEvents="none"
          testID="new-workspace-project-shortcuts-fade"
        >
          <EdgeFade edge="bottom" solidFraction={0} backdrop="surface1" style={styles.fadeFill} />
        </Animated.View>
      </View>
    </View>
  );
});

function ProjectShortcut({
  item,
  label,
  project,
  hostLabel,
  isPending,
}: {
  item: HostProjectListItem;
  label: string;
  project: NewWorkspaceFormProps["project"];
  hostLabel: string;
  isPending: boolean;
}) {
  const { t } = useTranslation();
  const iconDataUri = project.iconDataByProjectViewKey.get(item.viewKey) ?? null;
  const icon = useMemo(
    () => (
      <View testID={`new-workspace-shortcut-project-icon:${item.viewKey}`}>
        <ProjectIcon
          projectViewKey={item.viewKey}
          projectName={item.projectName}
          iconDataUri={iconDataUri}
        />
      </View>
    ),
    [iconDataUri, item.projectName, item.viewKey],
  );
  const id = projectOptionId(item.viewKey);
  const path = getHostProjectSourceDirectory(item, project.selectedServerId) ?? item.iconWorkingDir;
  const hint = `${path}\n${hostLabel}`;
  return (
    <Tooltip delayDuration={300} enabledOnDesktop={!isPending}>
      <TooltipTrigger asChild>
        <View style={styles.optionWrap}>
          <ShortcutOption
            value={id}
            disabled={isPending}
            icon={icon}
            hint={hint}
            testID={`new-workspace-shortcut-${id}`}
          >
            {label}
          </ShortcutOption>
        </View>
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        align="start"
        maxWidth={480}
        style={styles.projectTooltip}
        testID="new-workspace-project-shortcut-details"
      >
        <Text style={styles.tooltipName}>{item.projectName}</Text>
        <Text style={styles.tooltipPath}>{path}</Text>
        <Text style={styles.tooltipHost}>
          {t("newWorkspace.fields.host")}: {hostLabel}
        </Text>
      </TooltipContent>
    </Tooltip>
  );
}

function ProfileButtons({
  label,
  controls,
  configuration,
  disabled,
  scrollRef,
}: {
  label: string;
  controls: DraftAgentControlsProps;
  configuration: AgentProfileConfiguration | null;
  disabled: boolean;
  scrollRef: React.RefObject<unknown>;
}) {
  const availableProviders = useMemo(
    () => controls.modelSelectorProviders.map((provider) => provider.id),
    [controls.modelSelectorProviders],
  );
  const target = useMemo<AgentProfileApplyTarget>(
    () => ({ kind: "draft", controls: { applyProfile: controls.onApplyAgentProfile } }),
    [controls.onApplyAgentProfile],
  );
  const profiles = useAgentProfilePicker({
    serverId: controls.modelSelectorServerId ?? null,
    availableProviders,
    target,
  });
  const { profiles: definitions } = useAgentProfiles(controls.modelSelectorServerId ?? null);
  const selectedProfileId = useMemo(() => {
    if (!definitions || !configuration) return null;
    return matchingAgentProfileId(definitions, configuration, availableProviders);
  }, [availableProviders, configuration, definitions]);
  const isDisabled = controls.disabled || disabled;
  const options = useMemo<readonly ShortcutListboxOption<string>[]>(
    () =>
      profiles?.rows.map((profile) => ({
        value: profile.id,
        disabled: isDisabled,
      })) ?? EMPTY_OPTIONS,
    [isDisabled, profiles?.rows],
  );
  if (!profiles || profiles.rows.length === 0) return null;
  return (
    <ShortcutListbox
      label={label}
      options={options}
      selectedValue={selectedProfileId}
      onSelect={profiles.applyProfile}
      scrollRef={scrollRef}
    >
      {profiles.rows.map((profile) => (
        <ShortcutOption
          key={profile.id}
          value={profile.id}
          hint={profile.summary}
          disabled={isDisabled}
          testID={`new-workspace-shortcut-profile:${profile.id}`}
        >
          {profile.name}
        </ShortcutOption>
      ))}
    </ShortcutListbox>
  );
}

function HostShortcuts({
  host,
  isPending,
  onLayout,
}: Pick<NewWorkspaceFormProps, "host" | "isPending"> & {
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const { t } = useTranslation();
  const hostOptions = useMemo<ShortcutListboxOption<string>[]>(
    () => host.allHosts.map((item) => ({ value: item.serverId, disabled: isPending })),
    [host.allHosts, isPending],
  );
  const hostLabel = t("newWorkspace.fields.host");
  return (
    <View style={styles.cardBand} onLayout={onLayout} testID="new-workspace-host-shortcuts">
      <View style={styles.sectionHeader}>
        <Text style={styles.label}>{hostLabel}</Text>
      </View>
      <View style={styles.rowListInset}>
        <ShortcutListbox
          label={hostLabel}
          options={hostOptions}
          selectedValue={host.selectedServerId || null}
          onSelect={host.onSelect}
        >
          {host.allHosts.map((item) => (
            <HostShortcutOption
              key={item.serverId}
              item={item}
              selected={item.serverId === host.selectedServerId}
              disabled={isPending}
            />
          ))}
        </ShortcutListbox>
      </View>
      {/* Placed after the listbox in DOM so Tab visits Host -> Add host -> Filter projects. */}
      <View style={styles.hostAddSlot}>
        <Button
          size="sm"
          variant="ghost"
          leftIcon={Plus}
          onPress={host.onAddHost}
          disabled={isPending}
          style={styles.actionPill}
          testID="new-workspace-add-host"
        >
          {t("settings.addHost")}
        </Button>
      </View>
    </View>
  );
}

interface IsolationShortcutsHandle {
  focus: () => boolean;
}

const IsolationShortcuts = forwardRef<
  IsolationShortcutsHandle,
  Pick<NewWorkspaceFormProps, "project" | "isolation" | "isPending"> & {
    isolationDetailControl?: ReactElement | null;
    pluginItems?: ReactNode;
    onLayout?: (event: LayoutChangeEvent) => void;
    onShiftTabBefore?: () => boolean;
  }
>(function IsolationShortcuts(
  {
    project,
    isolation,
    isPending,
    isolationDetailControl,
    pluginItems,
    onLayout,
    onShiftTabBefore,
  },
  ref,
) {
  const { t } = useTranslation();
  const listboxRef = useRef<ShortcutListboxHandle>(null);
  const newestWorktree = isolation.existingWorktrees[0];
  const forcedWorktree = !isolation.supportsMultiplicity;
  const showExistingWorktree =
    !forcedWorktree && isolation.canCreateWorktree && Boolean(newestWorktree);
  const selectedIsolation: IsolationChoice = forcedWorktree ? "worktree" : isolation.choice;
  const localDisabled = isPending || !project.selectedProject || forcedWorktree;
  const worktreeDisabled =
    isPending || (forcedWorktree ? !project.selectedProject : !isolation.canCreateWorktree);
  const isolationOptions = useMemo<ShortcutListboxOption<IsolationChoice>[]>(() => {
    const options: ShortcutListboxOption<IsolationChoice>[] = [
      { value: "local", disabled: localDisabled },
      { value: "worktree", disabled: worktreeDisabled },
    ];
    if (showExistingWorktree) {
      options.push({ value: "existing", disabled: isPending });
    }
    return options;
  }, [isPending, localDisabled, showExistingWorktree, worktreeDisabled]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => listboxRef.current?.focusOption() ?? false,
    }),
    [],
  );

  const handleSelectIsolation = useCallback(
    (choice: IsolationChoice) => {
      if (forcedWorktree && choice === "local") return;
      if (choice === "existing") {
        const path = isolation.existingWorktreePath ?? newestWorktree?.path;
        if (path) isolation.onChooseExistingWorktree(path);
        return;
      }
      isolation.onSelect(choice);
    },
    [forcedWorktree, isolation, newestWorktree?.path],
  );

  const handleTab = useCallback(
    (direction: "forward" | "backward") => {
      if (direction === "backward") {
        return onShiftTabBefore?.() ?? false;
      }
      return false;
    },
    [onShiftTabBefore],
  );

  const isolationLabel = t("newWorkspace.isolation.label");
  return (
    <View
      style={styles.cardBandBordered}
      onLayout={onLayout}
      testID="new-workspace-isolation-shortcuts"
    >
      <Text style={styles.label}>{isolationLabel}</Text>
      <View style={styles.isolationRow}>
        <View style={styles.rowListInset}>
          <ShortcutListbox
            ref={listboxRef}
            label={isolationLabel}
            options={isolationOptions}
            selectedValue={selectedIsolation}
            onSelect={handleSelectIsolation}
            onTab={handleTab}
          >
            <ShortcutOption
              value="local"
              disabled={localDisabled}
              testID="new-workspace-shortcut-isolation:local"
            >
              {t("newWorkspace.isolation.local")}
            </ShortcutOption>
            <ShortcutOption
              value="worktree"
              disabled={worktreeDisabled}
              testID="new-workspace-shortcut-isolation:worktree"
            >
              {t("newWorkspace.isolation.worktree")}
            </ShortcutOption>
            {showExistingWorktree ? (
              <ShortcutOption
                value="existing"
                disabled={isPending}
                testID="new-workspace-shortcut-isolation:existing"
              >
                {t("newWorkspace.isolation.existing")}
              </ShortcutOption>
            ) : null}
          </ShortcutListbox>
        </View>
        {isolationDetailControl ? (
          <View style={styles.inlineDetail}>{isolationDetailControl}</View>
        ) : null}
        {pluginItems}
      </View>
    </View>
  );
});

function ProfileShortcuts({
  agentControls,
  agentConfiguration,
  profilesDisabled,
  onLayout,
}: {
  agentControls: DraftAgentControlsProps | undefined;
  agentConfiguration: AgentProfileConfiguration | null;
  profilesDisabled: boolean;
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const { t } = useTranslation();
  const profileScrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const profilesLabel = t("settings.hostSections.agentProfiles");
  return (
    <View
      style={styles.cardBandBordered}
      onLayout={onLayout}
      testID="new-workspace-profile-shortcuts"
    >
      <Text style={styles.label}>{profilesLabel}</Text>
      <View style={styles.profileViewport}>
        <ScrollView
          ref={profileScrollRef}
          style={styles.profileScroll}
          tabIndex={isWeb ? -1 : undefined}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          {agentControls ? (
            <ProfileButtons
              label={profilesLabel}
              controls={agentControls}
              configuration={agentConfiguration}
              disabled={profilesDisabled}
              scrollRef={profileScrollRef}
            />
          ) : (
            <ShortcutListbox
              label={profilesLabel}
              options={EMPTY_OPTIONS}
              selectedValue={null}
              onSelect={noopSelect}
            >
              {null}
            </ShortcutListbox>
          )}
        </ScrollView>
      </View>
    </View>
  );
}

interface SetupSectionHeights {
  title: number;
  host: number;
  projectHeader: number;
  isolation: number;
  profiles: number;
}

const INITIAL_SECTION_HEIGHTS: SetupSectionHeights = {
  title: 0,
  host: 0,
  projectHeader: 0,
  isolation: 0,
  profiles: 0,
};

export const NewWorkspaceShortcuts = forwardRef<
  NewWorkspaceShortcutsHandle,
  NewWorkspaceShortcutsProps
>(function NewWorkspaceShortcuts(
  {
    project,
    host,
    isolation,
    isPending,
    isShortcutsActive,
    availableHeight,
    launchControl,
    isolationDetailControl,
    pluginItems,
    onImportSession,
    agentControls,
    agentConfiguration,
    profilesDisabled,
  },
  ref,
) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const projectShortcutsRef = useRef<ProjectShortcutsHandle>(null);
  const isolationShortcutsRef = useRef<IsolationShortcutsHandle>(null);
  const [sectionHeights, setSectionHeights] =
    useState<SetupSectionHeights>(INITIAL_SECTION_HEIGHTS);

  const measureSection = useCallback(
    (key: keyof SetupSectionHeights) => (event: LayoutChangeEvent) => {
      const nextHeight = Math.ceil(event.nativeEvent.layout.height);
      setSectionHeights((current) =>
        current[key] === nextHeight ? current : { ...current, [key]: nextHeight },
      );
    },
    [],
  );
  const handleTitleLayout = useMemo(() => measureSection("title"), [measureSection]);
  const handleHostLayout = useMemo(() => measureSection("host"), [measureSection]);
  const handleProjectHeaderLayout = useMemo(
    () => measureSection("projectHeader"),
    [measureSection],
  );
  const handleIsolationLayout = useMemo(() => measureSection("isolation"), [measureSection]);
  const handleProfilesLayout = useMemo(() => measureSection("profiles"), [measureSection]);

  useImperativeHandle(
    ref,
    () => ({
      focusProjectFilter: () => projectShortcutsRef.current?.focusFilter(),
    }),
    [],
  );

  const focusIsolation = useCallback(() => isolationShortcutsRef.current?.focus() ?? false, []);
  const focusAddProject = useCallback(
    () => projectShortcutsRef.current?.focusAddProject() ?? false,
    [],
  );

  const minProjectViewportHeight =
    resolveLayoutValue(CONTROL_HEIGHTS.sm, { compactLayout: isCompact }) +
    PROJECT_LIST_VERTICAL_INSET;
  const maxProjectViewportHeight = useMemo(() => {
    if (availableHeight === undefined || availableHeight <= 0) return undefined;
    const measured =
      sectionHeights.host > 0 && sectionHeights.isolation > 0 && sectionHeights.profiles > 0;
    const fixedHeight = measured
      ? sectionHeights.title +
        sectionHeights.host +
        sectionHeights.projectHeader +
        sectionHeights.isolation +
        sectionHeights.profiles +
        SETUP_VERTICAL_CHROME
      : FALLBACK_FIXED_HEIGHT;
    return Math.max(minProjectViewportHeight, availableHeight - fixedHeight);
  }, [availableHeight, minProjectViewportHeight, sectionHeights]);

  return (
    <View
      style={availableHeight !== undefined ? styles.panelScrollable : styles.panel}
      testID="new-workspace-shortcuts"
    >
      <View style={styles.titleRow} onLayout={handleTitleLayout} testID="new-workspace-title-row">
        <Text style={styles.title} numberOfLines={1}>
          {t("newWorkspace.title")}
        </Text>
        <View style={styles.titleActions}>
          {!isCompact && onImportSession ? (
            <ImportSessionButton compact={false} onPress={onImportSession} />
          ) : null}
          {launchControl}
        </View>
      </View>

      <View
        style={availableHeight !== undefined ? styles.setupCardScrollable : styles.setupCard}
        testID="new-workspace-setup-card"
      >
        <HostShortcuts host={host} isPending={isPending} onLayout={handleHostLayout} />
        <ProjectShortcuts
          ref={projectShortcutsRef}
          project={project}
          host={host}
          isPending={isPending}
          isShortcutsActive={isShortcutsActive}
          isCompact={isCompact}
          maxViewportHeight={maxProjectViewportHeight}
          onHeaderLayout={handleProjectHeaderLayout}
          onTabAfterAddProject={focusIsolation}
        />
        <IsolationShortcuts
          ref={isolationShortcutsRef}
          project={project}
          isolation={isolation}
          isPending={isPending}
          isolationDetailControl={isolationDetailControl}
          pluginItems={pluginItems}
          onLayout={handleIsolationLayout}
          onShiftTabBefore={focusAddProject}
        />
        <ProfileShortcuts
          agentControls={agentControls}
          agentConfiguration={agentConfiguration}
          profilesDisabled={profilesDisabled}
          onLayout={handleProfilesLayout}
        />
      </View>
    </View>
  );
});

const PROJECT_FILTER_MAX_WIDTH = 240;

const styles = StyleSheet.create((theme) => ({
  panel: {
    flex: 1,
    minHeight: 0,
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    gap: theme.spacing[3],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[4],
  },
  panelScrollable: {
    flexShrink: 0,
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    gap: theme.spacing[3],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[4],
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[1],
    flexShrink: 0,
  },
  title: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: theme.fontSize["2xl"],
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foreground,
  },
  titleActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  setupCard: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.xl,
    borderWidth: 1,
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  setupCardScrollable: {
    flexShrink: 0,
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.xl,
    borderWidth: 1,
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  cardBand: {
    position: "relative",
    flexShrink: 0,
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3.5],
    paddingVertical: theme.spacing[3],
  },
  hostAddSlot: {
    position: "absolute",
    top: theme.spacing[3],
    right: theme.spacing[3.5],
  },
  cardBandBordered: {
    flexShrink: 0,
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3.5],
    paddingVertical: theme.spacing[3],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  projectBand: {
    flexGrow: 0,
    flexShrink: 1,
    // Keep at least one full row of projects plus header and padding so Isolation never overlaps.
    minHeight: mapLayout(
      CONTROL_HEIGHTS.sm,
      (height) => height * 2 + theme.spacing[1] + theme.spacing[2] + theme.spacing[3] * 2 + 1,
    ),
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3.5],
    paddingVertical: theme.spacing[3],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    overflow: "hidden",
  },
  actionPill: {
    borderRadius: theme.borderRadius.full,
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface0,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    height: CONTROL_HEIGHTS.sm,
  },
  rowListInset: { marginHorizontal: -theme.spacing[0.5] },
  label: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  projectHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    height: CONTROL_HEIGHTS.sm,
    flexShrink: 0,
  },
  projectHeaderActions: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  projectFilterField: {
    height: CONTROL_HEIGHTS.sm,
    maxWidth: PROJECT_FILTER_MAX_WIDTH,
  },
  // Negative vertical overhang matches FormTextInput's inline clear button so empty/filled heights stay identical.
  filterShortcutSlot: {
    marginVertical: -theme.spacing[1],
    justifyContent: "center",
  },
  // Grows naturally with project count and shrinks to scroll once the viewport limit is reached.
  // Negative horizontal inset aligns option edges with the label rail while preserving 2px focus ring room.
  projectViewport: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: mapLayout(CONTROL_HEIGHTS.sm, (height) => height + theme.spacing[1]),
    marginHorizontal: -theme.spacing[0.5],
    overflow: "hidden",
  },
  projectScroll: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: 0,
  },
  isolationRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  inlineDetail: {
    minWidth: 0,
    flexShrink: 1,
  },
  profileViewport: {
    minHeight: theme.spacing[8],
    maxHeight: theme.spacing[20],
    marginHorizontal: -theme.spacing[0.5],
    overflow: "hidden",
  },
  profileScroll: {
    flexGrow: 0,
    flexShrink: 1,
  },
  emptyProjects: {
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[0.5],
  },
  emptyProjectsText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  fadeFill: { flex: 1 },
  projectTooltip: { padding: theme.spacing[3], gap: theme.spacing[1] },
  tooltipName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  tooltipPath: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  tooltipHost: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  optionWrap: { maxWidth: "100%" },
}));
