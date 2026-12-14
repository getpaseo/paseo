import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import type { CheckoutWorktree, TerminalProfile } from "@getpaseo/protocol/messages";
import { Combobox, type ComboboxOption, type ComboboxProps } from "@/components/ui/combobox";
import type { LaunchTarget } from "@/new-workspace-launch/target";
import type { HostProjectListItem } from "@/projects/host-projects";
import type { HostProfile } from "@/types/host-connection";
import {
  branchNameFromRef,
  refListOptions,
  type PickerItem,
  type RefAction,
} from "../../new-workspace-picker-item";
import type { ExistingWorktree } from "../existing-worktrees";
import { worktreeHoldingBranch } from "../setup-model";
import { FieldTrigger } from "./field-trigger";
import { branchIcon, pullRequestIcon } from "./icons";
import { LaunchControl } from "./launch-control";
import { RefOption, WorktreeOption, type BranchHolder } from "./options";
import { RefPickerToolbar, type RefList } from "./ref-picker-toolbar";

type Isolation = "local" | "worktree";
/** The Isolation field's choice. Existing worktree creates a local workspace at the worktree. */
export type IsolationChoice = Isolation | "existing";
type RenderOption = NonNullable<ComboboxProps["renderOption"]>;

interface PickerControl {
  anchorRef: RefObject<View | null>;
  open: () => void;
  openState: boolean;
  onOpenChange: (open: boolean) => void;
}

export interface NewWorkspaceFormProps {
  isPending: boolean;
  /** Plugin fields, drawn alongside inline setup controls. */
  pluginItems: ReactNode;
  /**
   * Where focus goes when a field's picker closes, so the user keeps typing the prompt. Without
   * one, focus returns to the field that opened the picker.
   */
  restoreFocusRef?: RefObject<unknown>;
  project: {
    projectByOptionId: Map<string, HostProjectListItem>;
    iconDataByProjectViewKey: Map<string, string | null>;
    selectedProject: HostProjectListItem | null;
    selectedOptionId: string;
    selectedServerId: string;
    onSelect: (id: string) => void;
    onAddProject: () => void;
  };
  host: {
    allHosts: HostProfile[];
    selectedServerId: string;
    onSelect: (id: string) => void;
    onAddHost: () => void;
  };
  isolation: {
    choice: IsolationChoice;
    supportsMultiplicity: boolean;
    canCreateWorktree: boolean;
    onSelect: (isolation: Isolation) => void;
    /** The project's worktrees other than its own directory, newest first. */
    existingWorktrees: readonly ExistingWorktree[];
    existingWorktreePath: string | null;
    onChooseExistingWorktree: (path: string) => void;
  };
  base: PickerControl & {
    selectedSourceDirectory: string | null;
    selectedItem: PickerItem | null;
    triggerLabel: string;
    options: ComboboxOption[];
    itemById: Map<string, PickerItem>;
    selectedOptionId: string;
    onSelect: (id: string) => void;
    setSearchQuery: (query: string) => void;
    /** True while the initial branch list for this project has not arrived yet. */
    isBranchesLoading: boolean;
    isBranchesFetching: boolean;
    isPrsFetching: boolean;
    showRefPicker: boolean;
    /** Every git worktree of the project, to say where a branch is already checked out. */
    worktrees: readonly CheckoutWorktree[];
    actionFor: Record<RefList, RefAction>;
    onActionChange: (list: RefList, action: RefAction) => void;
    /** Whether the host lets the user pick the action; otherwise each list keeps its default. */
    canChooseAction: boolean;
    /** Selects the forge's change-request words, such as "Merge requests" on GitLab. */
    changeRequestContext: "mr" | undefined;
  };
  launch: {
    serverId: string;
    target: LaunchTarget;
    onChange: (target: LaunchTarget) => void;
    profiles: readonly TerminalProfile[];
    disabled: boolean;
  };
}

export interface NewWorkspaceInlineControls {
  launchControl: ReactElement;
  isolationDetailControl: ReactElement | null;
  pluginItems: ReactNode;
  pickers: ReactElement;
}

/** Picks which existing worktree the workspace works in. */
function useWorktreePicker(isolation: NewWorkspaceFormProps["isolation"], isPending: boolean) {
  const { existingWorktrees, existingWorktreePath, onChooseExistingWorktree } = isolation;
  const anchorRef = useRef<View>(null);
  const [openState, setOpenState] = useState(false);
  const selected = existingWorktrees.find((worktree) => worktree.path === existingWorktreePath);
  const options = useMemo<ComboboxOption[]>(
    () => existingWorktrees.map((worktree) => ({ id: worktree.path, label: worktree.name })),
    [existingWorktrees],
  );
  const open = useCallback(() => setOpenState(true), []);
  const onSelect = useCallback(
    (path: string) => {
      onChooseExistingWorktree(path);
      setOpenState(false);
    },
    [onChooseExistingWorktree],
  );
  const renderOption = useCallback<RenderOption>(
    (row) => (
      <WorktreeOption
        {...row}
        worktree={existingWorktrees.find((worktree) => worktree.path === row.option.id)}
        disabled={isPending}
      />
    ),
    [existingWorktrees, isPending],
  );
  return {
    anchorRef,
    openState,
    onOpenChange: setOpenState,
    open,
    selected,
    options,
    onSelect,
    renderOption,
  };
}

function refListOf(item: PickerItem | null | undefined): RefList {
  return item?.kind ?? "branch";
}

/** Where a checkout of `item` would work, when a worktree already has the branch. */
function branchHolderOf(
  item: PickerItem | undefined,
  action: RefAction,
  worktrees: readonly CheckoutWorktree[],
): BranchHolder {
  if (item?.kind !== "branch" || action !== "checkout") return null;
  const holder = worktreeHoldingBranch(worktrees, branchNameFromRef(item.refName));
  if (!holder) return null;
  return holder.containsCwd ? "project-directory" : "worktree";
}

/**
 * The ref picker's two lists, the action control, and what the trigger says. Branching off reads
 * "from <ref>" on a badge, which has no label of its own; working on the pick names what it is.
 */
function useRefPicker(base: NewWorkspaceFormProps["base"], isPending: boolean) {
  const { t } = useTranslation();
  const { options: allOptions, itemById, selectedItem, selectedOptionId, worktrees } = base;
  const { open: openPicker, onSelect, actionFor, onActionChange } = base;
  const context = base.changeRequestContext;
  const [list, setList] = useState<RefList>("branch");
  const action = actionFor[list];
  const options = useMemo(() => {
    // Wait for the initial branch list instead of painting a lone base row at index 0 that
    // jumps down the moment newer branches arrive; the trigger already names the current base.
    if (list === "branch" && base.isBranchesLoading) return [];
    return refListOptions({ options: allOptions, itemById, selectedOptionId, kind: list, action });
  }, [action, allOptions, base.isBranchesLoading, itemById, list, selectedOptionId]);
  // Opens on the list the current pick is in.
  const open = useCallback(() => {
    setList(refListOf(selectedItem));
    openPicker();
  }, [openPicker, selectedItem]);
  const handleActionChange = useCallback(
    (next: RefAction) => onActionChange(list, next),
    [list, onActionChange],
  );
  const renderOption = useCallback<RenderOption>(
    (row) => {
      const item = itemById.get(row.option.id);
      return (
        <RefOption
          {...row}
          item={item}
          heldIn={branchHolderOf(item, action, worktrees)}
          disabled={isPending}
        />
      );
    },
    [action, isPending, itemById, worktrees],
  );
  const toolbar = useMemo(
    () => (
      <RefPickerToolbar
        list={list}
        onListChange={setList}
        action={action}
        onActionChange={handleActionChange}
        canChooseAction={base.canChooseAction}
        changeRequestContext={context}
      />
    ),
    [action, base.canChooseAction, context, handleActionChange, list],
  );
  const shown = itemById.get(selectedOptionId);
  const shownList = refListOf(shown);
  const shownAction = actionFor[shownList];
  const icon = shownList === "github-pr" ? pullRequestIcon : branchIcon;
  const checksOutBranch = shown?.kind === "branch" && shownAction === "checkout";
  const trigger =
    shownAction === "branch-off"
      ? { label: t("newWorkspace.refPicker.base"), qualifier: t("newWorkspace.refPicker.from") }
      : {
          label:
            shownList === "github-pr"
              ? t("newWorkspace.refPicker.pullRequest", { context })
              : t("newWorkspace.refPicker.branch"),
          qualifier: undefined,
        };
  const isCurrentListFetching = list === "github-pr" ? base.isPrsFetching : base.isBranchesFetching;
  const emptyText = isCurrentListFetching
    ? t("newWorkspace.refPicker.searching")
    : t("newWorkspace.refPicker.noMatchingRefs");
  return {
    options,
    open,
    onSelect,
    renderOption,
    toolbar,
    emptyText,
    searchPlaceholder:
      list === "github-pr"
        ? t("newWorkspace.refPicker.searchPullRequests", { context })
        : t("newWorkspace.refPicker.searchBranches"),
    trigger: {
      ...trigger,
      icon,
      // A checkout works on the branch itself, so its origin and local rows read the same.
      value: checksOutBranch ? branchNameFromRef(shown.refName) : base.triggerLabel,
    },
  };
}

/**
 * Builds the inline New workspace controls that pair with the top-level shortcut lists:
 * launch target (top title row), starting ref / existing worktree picker (Isolation row),
 * plugin items, and the anchored Combobox pickers.
 */
export function useNewWorkspaceForm(props: NewWorkspaceFormProps): NewWorkspaceInlineControls {
  const { t } = useTranslation();
  const { isPending, pluginItems, restoreFocusRef, isolation, base, launch } = props;
  const worktreePicker = useWorktreePicker(isolation, isPending);
  const refPicker = useRefPicker(base, isPending);
  const { choice } = isolation;

  const worktreeField =
    choice === "existing" && worktreePicker.selected ? (
      <FieldTrigger
        ref={worktreePicker.anchorRef}
        variant="badge"
        size="sm"
        label={t("newWorkspace.worktreePicker.title")}
        tooltip={t("newWorkspace.tooltips.worktree")}
        icon={branchIcon}
        value={worktreePicker.selected.name}
        onPress={worktreePicker.open}
        disabled={isPending}
        testID="new-workspace-worktree-picker-trigger"
      />
    ) : null;
  const refField =
    base.showRefPicker && !worktreeField ? (
      <FieldTrigger
        ref={base.anchorRef}
        variant="badge"
        size="sm"
        label={refPicker.trigger.label}
        accessibilityLabel={t("newWorkspace.refPicker.startingRef")}
        tooltip={t("newWorkspace.tooltips.startingRef")}
        icon={refPicker.trigger.icon}
        qualifier={refPicker.trigger.qualifier}
        value={refPicker.trigger.value}
        onPress={refPicker.open}
        disabled={isPending || !base.selectedSourceDirectory}
        testID="new-workspace-ref-picker-trigger"
      />
    ) : null;

  const launchControl = (
    <LaunchControl
      variant="badge"
      size="sm"
      bordered
      serverId={launch.serverId}
      target={launch.target}
      onChange={launch.onChange}
      profiles={launch.profiles}
      disabled={launch.disabled}
    />
  );

  const pickers = (
    <>
      <Combobox
        options={refPicker.options}
        value={base.selectedOptionId}
        onSelect={refPicker.onSelect}
        searchable
        searchPlaceholder={refPicker.searchPlaceholder}
        title={t("newWorkspace.refPicker.title")}
        open={base.openState}
        onOpenChange={base.onOpenChange}
        onSearchQueryChange={base.setSearchQuery}
        desktopPlacement="bottom-start"
        desktopMinWidth={440}
        desktopFixedHeight={400}
        anchorRef={base.anchorRef}
        restoreFocusRef={restoreFocusRef}
        emptyText={refPicker.emptyText}
        toolbar={refPicker.toolbar}
        renderOption={refPicker.renderOption}
      />
      <Combobox
        options={worktreePicker.options}
        value={worktreePicker.selected?.path ?? ""}
        onSelect={worktreePicker.onSelect}
        searchable
        searchPlaceholder={t("newWorkspace.worktreePicker.searchPlaceholder")}
        title={t("newWorkspace.worktreePicker.title")}
        open={worktreePicker.openState}
        onOpenChange={worktreePicker.onOpenChange}
        desktopPlacement="bottom-start"
        desktopMinWidth={360}
        anchorRef={worktreePicker.anchorRef}
        restoreFocusRef={restoreFocusRef}
        emptyText={t("newWorkspace.worktreePicker.empty")}
        renderOption={worktreePicker.renderOption}
      />
    </>
  );

  return {
    launchControl,
    isolationDetailControl: worktreeField ?? refField,
    pluginItems,
    pickers,
  };
}
